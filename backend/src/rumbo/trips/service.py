import uuid
from datetime import UTC, datetime

from fastapi import HTTPException, status
from sqlalchemy import exists, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant import service as assistant_service
from rumbo.auth.models import User
from rumbo.budget.models import Expense, ExpenseShare, Settlement
from rumbo.common.errors import CodedHTTPException
from rumbo.integrations.routing import Router
from rumbo.trips import legs
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Trip, TripMember
from rumbo.trips.schemas import MemberOut, TripCreate, TripOut, TripUpdate


def _out(trip: Trip, role: str) -> TripOut:
    data = {name: getattr(trip, name) for name in TripOut.model_fields if name != "role"}
    return TripOut(**data, role=role)


def conflict(message: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, message)


class _MemberHasBudgetEntries(CodedHTTPException):
    def __init__(self) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            "member_has_budget_entries",
            "Settle or reassign this member's expenses first.",
        )


async def _has_budget_entries(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    """Any expense paid, share held or settlement of this member in the trip, soft-deleted rows
    included: they keep referencing the membership (composite FKs)."""
    return bool(
        await db.scalar(
            select(
                or_(
                    exists().where(Expense.trip_id == trip_id, Expense.paid_by_user_id == user_id),
                    exists().where(
                        ExpenseShare.trip_id == trip_id, ExpenseShare.user_id == user_id
                    ),
                    exists().where(
                        Settlement.trip_id == trip_id,
                        or_(Settlement.from_user_id == user_id, Settlement.to_user_id == user_id),
                    ),
                )
            )
        )
    )


async def list_trips(db: AsyncSession, user: User) -> list[TripOut]:
    rows = await db.execute(
        select(Trip, TripMember.role)
        .join(TripMember, TripMember.trip_id == Trip.id)
        .where(TripMember.user_id == user.id, Trip.deleted_at.is_(None))
        .order_by(Trip.start_date.asc().nulls_last(), Trip.created_at.desc())
    )
    return [_out(trip, role) for trip, role in rows.all()]


async def create_trip(db: AsyncSession, user: User, body: TripCreate) -> TripOut:
    values = body.model_dump(exclude_none=True)
    trip = Trip(**values)
    db.add(trip)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise conflict("A trip with this id already exists") from None
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    await db.commit()
    return _out(trip, "owner")


def get_trip(access: TripAccess) -> TripOut:
    return _out(access.trip, access.role)


async def update_trip(
    db: AsyncSession, access: TripAccess, body: TripUpdate, router: Router | None = None
) -> TripOut:
    changes = body.model_dump(exclude_unset=True)
    trip = access.trip
    # Days carry no dates (date = start_date + position), so moving the start date shifts the
    # end date by the same amount unless the client sends one, and leaves the days alone.
    if (
        "start_date" in changes
        and "end_date" not in changes
        and changes["start_date"] is not None
        and trip.start_date is not None
        and trip.end_date is not None
    ):
        changes["end_date"] = trip.end_date + (changes["start_date"] - trip.start_date)
    start = changes.get("start_date", trip.start_date)
    end = changes.get("end_date", trip.end_date)
    if start is not None and end is not None and end < start:
        raise HTTPException(422, "end_date must not be before start_date")
    # ORM attribute assignment so the version bump event fires.
    profile_changed = "vehicle_profile" in changes and changes["vehicle_profile"] != (
        trip.vehicle_profile
    )
    for field, value in changes.items():
        setattr(trip, field, value)
    # Legs of the old profile are wrong (or not applicable): drop them all in this transaction.
    # Without a router (sync push) they stay uncomputed until POST /legs/recompute.
    pairs = await legs.invalidate_all(db, trip.id) if profile_changed else []
    await db.commit()
    if pairs and router is not None:
        await legs.compute(db, trip, router, pairs)
    await db.refresh(trip)
    return _out(trip, access.role)


async def delete_trip(db: AsyncSession, access: TripAccess) -> None:
    """Soft delete. The trip's chat sessions and messages go in the same transaction
    (AI_FLOW: chat data is deleted with the trip). The trip row itself stays."""
    access.trip.deleted_at = datetime.now(UTC)
    await assistant_service.delete_trip_chats(db, access.trip.id)
    await db.commit()


async def list_members(db: AsyncSession, trip_id: uuid.UUID) -> list[MemberOut]:
    rows = await db.execute(
        select(User, TripMember.role)
        .join(TripMember, TripMember.user_id == User.id)
        .where(TripMember.trip_id == trip_id)
        .order_by(User.email)
    )
    return [
        MemberOut(user_id=u.id, email=u.email, display_name=u.display_name, role=role)
        for u, role in rows.all()
    ]


async def _lock_owners(db: AsyncSession, trip_id: uuid.UUID) -> int:
    """Lock the trip's owner rows and return how many there are.

    Concurrent demotions/removals serialize here; the loser re-evaluates the
    owner set after the winner commits, so the last owner cannot disappear.
    """
    rows = await db.scalars(
        select(TripMember)
        .where(TripMember.trip_id == trip_id, TripMember.role == "owner")
        .order_by(TripMember.user_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    return len(rows.all())


async def change_role(
    db: AsyncSession, access: TripAccess, user_id: uuid.UUID, role: str
) -> MemberOut:
    owners = await _lock_owners(db, access.trip.id)
    member = await db.get(TripMember, (access.trip.id, user_id), populate_existing=True)
    if member is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Member not found")
    if member.role == "owner" and role != "owner" and owners <= 1:
        raise conflict("A trip needs at least one owner")
    member.role = role
    await db.commit()
    user = await db.get(User, user_id)
    if user is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Member not found")
    return MemberOut(
        user_id=user.id,
        email=user.email,
        display_name=user.display_name,
        role=role,
    )


async def remove_member(db: AsyncSession, access: TripAccess, user_id: uuid.UUID) -> None:
    """Owners remove anyone; every member may remove themselves (leave)."""
    if user_id != access.user.id and access.role != "owner":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only owners can remove other members")
    owners = await _lock_owners(db, access.trip.id)
    member = await db.get(TripMember, (access.trip.id, user_id), populate_existing=True)
    if member is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Member not found")
    if member.role == "owner" and owners <= 1:
        raise conflict("A trip needs at least one owner")
    if await _has_budget_entries(db, access.trip.id, user_id):
        raise _MemberHasBudgetEntries()
    await db.delete(member)
    await db.commit()
