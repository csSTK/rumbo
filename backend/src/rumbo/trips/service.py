import uuid
from datetime import UTC, datetime

from fastapi import HTTPException, status
from sqlalchemy import exists, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth import service as auth_service
from rumbo.auth.models import User
from rumbo.budget.models import Expense, ExpenseShare, Settlement
from rumbo.config import Settings
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Trip, TripMember
from rumbo.trips.schemas import MemberOut, TripCreate, TripOut, TripUpdate


def _out(trip: Trip, role: str) -> TripOut:
    data = {name: getattr(trip, name) for name in TripOut.model_fields if name != "role"}
    return TripOut(**data, role=role)


def _conflict(message: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, message)


class _MemberHasBudgetEntries(HTTPException):
    code = "member_has_budget_entries"

    def __init__(self) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT, "Settle or reassign this member's expenses first."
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
        raise _conflict("A trip with this id already exists") from None
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    await db.commit()
    return _out(trip, "owner")


def get_trip(access: TripAccess) -> TripOut:
    return _out(access.trip, access.role)


async def update_trip(db: AsyncSession, access: TripAccess, body: TripUpdate) -> TripOut:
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
    for field, value in changes.items():
        setattr(trip, field, value)
    await db.commit()
    await db.refresh(trip)
    return _out(trip, access.role)


async def delete_trip(db: AsyncSession, access: TripAccess) -> None:
    access.trip.deleted_at = datetime.now(UTC)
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


async def _owner_count(db: AsyncSession, trip_id: uuid.UUID) -> int:
    return int(
        await db.scalar(
            select(func.count())
            .select_from(TripMember)
            .where(TripMember.trip_id == trip_id, TripMember.role == "owner")
        )
        or 0
    )


async def invite_member(
    db: AsyncSession, settings: Settings, access: TripAccess, email: str, role: str
) -> MemberOut:
    user = await auth_service.get_or_create_user(db, email)
    if await db.get(TripMember, (access.trip.id, user.id)) is not None:
        raise _conflict("Already a member of this trip")
    db.add(TripMember(trip_id=access.trip.id, user_id=user.id, role=role))
    await db.commit()
    # The invitee gets a login link, so they can sign in and see the trip.
    await auth_service.request_magic_link(db, settings, email)
    return MemberOut(
        user_id=user.id,
        email=user.email,
        display_name=user.display_name,
        role=role,
    )


async def change_role(
    db: AsyncSession, access: TripAccess, user_id: uuid.UUID, role: str
) -> MemberOut:
    member = await db.get(TripMember, (access.trip.id, user_id))
    if member is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Member not found")
    if member.role == "owner" and role != "owner" and await _owner_count(db, access.trip.id) <= 1:
        raise _conflict("A trip needs at least one owner")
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
    member = await db.get(TripMember, (access.trip.id, user_id))
    if member is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Member not found")
    if member.role == "owner" and await _owner_count(db, access.trip.id) <= 1:
        raise _conflict("A trip needs at least one owner")
    if await _has_budget_entries(db, access.trip.id, user_id):
        raise _MemberHasBudgetEntries()
    await db.delete(member)
    await db.commit()
