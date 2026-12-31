import uuid
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import exists, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant import service as assistant_service
from rumbo.auth.models import User
from rumbo.bookings.service import clear_travellers
from rumbo.budget.fx import FxError, convert
from rumbo.budget.service import member_has_open_balance, trip_has_entries
from rumbo.calendar_feeds.service import revoke_member_feed
from rumbo.calendar_sync.links import mark_removing
from rumbo.checklist.service import clear_assignments
from rumbo.common.errors import CodedHTTPException
from rumbo.integrations.fx import RateSource
from rumbo.integrations.routing import Router
from rumbo.notes.service import delete_member_notes
from rumbo.polls.service import clear_open_votes
from rumbo.trips import absences, legs
from rumbo.trips.access import TripAccess
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Place, Trip, TripMember, TripParticipant
from rumbo.trips.places import usable_in_trip
from rumbo.trips.schemas import (
    FormerMemberOut,
    MemberOut,
    MyMembershipOut,
    OriginOut,
    TripCreate,
    TripOut,
    TripUpdate,
)

VEHICLE_DIMENSION_FIELDS = (
    "vehicle_height_m",
    "vehicle_width_m",
    "vehicle_length_m",
    "vehicle_weight_t",
)


def _origin_out(place: Place | None) -> OriginOut | None:
    if place is None or place.deleted_at is not None:
        return None
    return OriginOut(
        id=place.id,
        name=place.name,
        lat=place.location[1],
        lon=place.location[0],
        timezone=place.timezone,
    )


async def _origins(db: AsyncSession, trips: list[Trip]) -> dict[uuid.UUID, Place]:
    ids = {t.origin_place_id for t in trips if t.origin_place_id is not None}
    if not ids:
        return {}
    return {p.id: p for p in await db.scalars(select(Place).where(Place.id.in_(ids)))}


def _build(trip: Trip, role: str, origin: Place | None) -> TripOut:
    skip = {"role", "origin"}
    data = {name: getattr(trip, name) for name in TripOut.model_fields if name not in skip}
    return TripOut(**data, origin=_origin_out(origin), role=role)


async def _out(db: AsyncSession, trip: Trip, role: str) -> TripOut:
    origin = await db.get(Place, trip.origin_place_id) if trip.origin_place_id else None
    return _build(trip, role, origin)


def conflict(message: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, message)


class _MemberHasBudgetEntries(CodedHTTPException):
    def __init__(self) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            "member_has_budget_entries",
            "This member has an open balance. Settle up first.",
        )


class _CurrencyLocked(CodedHTTPException):
    def __init__(self) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            "trip_currency_locked",
            "The trip currency cannot change once the trip has expenses or settlements.",
        )


class _FuelNotApplicable(CodedHTTPException):
    def __init__(self) -> None:
        super().__init__(
            422,
            "fuel_settings_not_applicable",
            "Fuel settings are only for road trips with a vehicle.",
        )


class _FuelPriceMissing(CodedHTTPException):
    def __init__(self) -> None:
        super().__init__(
            422,
            "fuel_price_missing",
            "A fuel price currency needs a fuel price.",
        )


_FUEL_INPUTS = ("fuel_consumption_per_100", "fuel_price", "fuel_price_currency")
_FUEL_ALL = (*_FUEL_INPUTS, "fuel_price_trip", "fuel_price_rate_date")
_PRICE_UNIT = Decimal("0.000001")
_PRICE_LIMIT = Decimal(10) ** 8


async def _convert_fuel_price(
    db: AsyncSession,
    price: Decimal,
    from_currency: str,
    to_currency: str,
    source: RateSource | None,
) -> tuple[Decimal | None, date | None]:
    """The price in the trip currency at full precision and the date of the rate, or (None, None)
    when no rate is available."""
    today = date.today()
    if from_currency == to_currency:
        return price, today
    try:
        # The conversion works in minor units; its major-unit rate keeps the price's precision.
        conversion = await convert(db, 1, from_currency, to_currency, today, source=source)
    except FxError:
        return None, None
    value = (price * conversion.rate).quantize(_PRICE_UNIT)
    if abs(value) >= _PRICE_LIMIT:  # does not fit numeric(14,6): treat as no rate
        return None, None
    return value, conversion.rate_date or today


async def _apply_fuel(
    db: AsyncSession, trip: Trip, changes: dict[str, Any], source: RateSource | None
) -> None:
    """Validate the fuel settings of this update and fold them (plus the server-owned converted
    price) into `changes`. Only a switch between ev and a combustion vehicle clears the stored
    settings (values sent in the same update still apply); leaving the driving styles keeps them
    hidden, and the converted price still follows a trip currency change."""
    sent = {f: changes[f] for f in _FUEL_INPUTS if f in changes}
    style = changes.get("travel_style", trip.travel_style)
    profile = changes.get("vehicle_profile", trip.vehicle_profile)
    applicable = style == "road_trip" and profile is not None
    if not applicable and any(v is not None for v in sent.values()):
        raise _FuelNotApplicable
    switched = "vehicle_profile" in changes and (changes["vehicle_profile"] == "ev") != (
        trip.vehicle_profile == "ev"
    )
    stored = {f: getattr(trip, f) for f in _FUEL_ALL}
    base = dict.fromkeys(_FUEL_ALL) if switched else stored
    out = {f: sent.get(f, base[f]) for f in _FUEL_INPUTS}
    out["fuel_price_trip"] = out["fuel_price_rate_date"] = None
    price = out["fuel_price"]
    if price is None:
        if sent.get("fuel_price_currency") and "fuel_price" not in sent:
            raise _FuelPriceMissing  # a currency alone is not a price
        out["fuel_price_currency"] = None  # the price and its currency are set together
    else:
        currency = out["fuel_price_currency"] or changes.get("currency", trip.currency)
        out["fuel_price_currency"] = currency
        trip_currency = changes.get("currency", trip.currency)
        touched = (
            price != base["fuel_price"]
            or currency != base["fuel_price_currency"]
            or trip_currency != trip.currency
            or (base["fuel_price_trip"] is None and bool(sent))
        )
        if touched:
            converted, rate_date = await _convert_fuel_price(
                db, price, currency, trip_currency, source
            )
            out["fuel_price_trip"], out["fuel_price_rate_date"] = converted, rate_date
        else:
            out["fuel_price_trip"] = base["fuel_price_trip"]
            out["fuel_price_rate_date"] = base["fuel_price_rate_date"]
    for f in _FUEL_ALL:
        if out[f] != stored[f]:
            changes[f] = out[f]
        else:
            changes.pop(f, None)


async def list_trips(db: AsyncSession, user: User) -> list[TripOut]:
    rows = await db.execute(
        select(Trip, TripMember.role)
        .join(TripMember, TripMember.trip_id == Trip.id)
        .where(TripMember.user_id == user.id, Trip.deleted_at.is_(None))
        .order_by(Trip.start_date.asc().nulls_last(), Trip.created_at.desc())
    )
    pairs = rows.all()
    origins = await _origins(db, [t for t, _ in pairs])
    return [_build(trip, role, origins.get(trip.origin_place_id)) for trip, role in pairs]  # type: ignore[arg-type]


async def _check_destination(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> None:
    if not await usable_in_trip(db, trip_id, place_id):
        raise HTTPException(422, "destination_place_id: unknown or unusable place")


async def _check_origin(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> None:
    if not await usable_in_trip(db, trip_id, place_id):
        raise HTTPException(422, "origin_place_id: unknown or unusable place")


async def create_trip(db: AsyncSession, user: User, body: TripCreate) -> TripOut:
    values = body.model_dump(exclude_none=True)
    values.setdefault("currency", user.home_currency)
    if body.destination_place_id is not None:
        # A new trip has no stops yet, so only shared-cache places pass.
        await _check_destination(db, body.id or uuid.uuid4(), body.destination_place_id)
    if body.origin_place_id is not None:
        await _check_origin(db, body.id or uuid.uuid4(), body.origin_place_id)
    trip = Trip(**values)
    db.add(trip)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise conflict("A trip with this id already exists") from None
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    await db.commit()
    return await _out(db, trip, "owner")


async def get_trip(db: AsyncSession, access: TripAccess) -> TripOut:
    return await _out(db, access.trip, access.role)


async def update_trip(
    db: AsyncSession,
    access: TripAccess,
    body: TripUpdate,
    router: Router | None = None,
    rates: RateSource | None = None,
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
    if "currency" in changes and changes["currency"] != trip.currency:
        await lock_trip(db, trip.id)
        if await trip_has_entries(db, trip.id):
            raise _CurrencyLocked
    new_destination = changes.get("destination_place_id")
    if new_destination is not None and new_destination != trip.destination_place_id:
        await _check_destination(db, trip.id, changes["destination_place_id"])
    new_origin = changes.get("origin_place_id")
    if new_origin is not None and new_origin != trip.origin_place_id:
        await _check_origin(db, trip.id, new_origin)
    origin_changed = "origin_place_id" in changes and changes["origin_place_id"] != (
        trip.origin_place_id
    )
    start = changes.get("start_date", trip.start_date)
    end = changes.get("end_date", trip.end_date)
    if start is not None and end is not None and end < start:
        raise HTTPException(422, "end_date must not be before start_date")
    # ORM attribute assignment so the version bump event fires.
    profile_changed = (
        "vehicle_profile" in changes and changes["vehicle_profile"] != (trip.vehicle_profile)
    ) or (
        "travel_style" in changes
        and (changes["travel_style"] == "city_trip") != (trip.travel_style == "city_trip")
    )
    # A camper's dimensions steer the route (height, width, weight restrictions).
    if (
        not profile_changed
        and changes.get("vehicle_profile", trip.vehicle_profile) == "camper"
        and changes.get("travel_style", trip.travel_style) != "city_trip"
    ):
        profile_changed = any(
            f in changes and changes[f] != getattr(trip, f) for f in VEHICLE_DIMENSION_FIELDS
        )
    await _apply_fuel(db, trip, changes, rates)
    for field, value in changes.items():
        setattr(trip, field, value)
    pairs = await legs.on_origin_changed(db, trip) if origin_changed else []
    # Legs of the old profile are wrong (or not applicable): drop them all in this transaction.
    # Without a router (sync push) they stay uncomputed until POST /legs/recompute.
    if profile_changed:
        pairs = await legs.invalidate_all(db, trip.id)
    await db.commit()
    if pairs and router is not None:
        await legs.compute(db, trip, router, pairs)
    await db.refresh(trip)
    return await _out(db, trip, access.role)


async def delete_trip(db: AsyncSession, access: TripAccess) -> None:
    """Soft delete. The trip's chat sessions and messages go in the same transaction
    (AI_FLOW: chat data is deleted with the trip). The trip row itself stays."""
    access.trip.deleted_at = datetime.now(UTC)
    await assistant_service.delete_trip_chats(db, access.trip.id)
    # The soft-deleted trip keeps its rows: every member's calendar events are removed remotely.
    await mark_removing(db, access.trip.id)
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


async def list_former_members(db: AsyncSession, trip_id: uuid.UUID) -> list[FormerMemberOut]:
    """People who left or were removed but still appear in the budget (named there as former
    members). Only a name: display name, else the email local part; no email."""
    rows = await db.scalars(
        select(User)
        .join(TripParticipant, TripParticipant.user_id == User.id)
        .where(
            TripParticipant.trip_id == trip_id,
            ~exists().where(TripMember.trip_id == trip_id, TripMember.user_id == User.id),
        )
        .order_by(User.email)
    )
    return [
        FormerMemberOut(user_id=u.id, name=u.display_name.strip() or u.email.split("@")[0])
        for u in rows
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
    # Same lock the checklist/itinerary writers take, so a concurrent assignment to this
    # member commits (and is cleared below) before the member row is deleted.
    await lock_trip(db, access.trip.id)
    owners = await _lock_owners(db, access.trip.id)
    # Exclusive row lock before the clears: a vote holding the member row (share lock) commits
    # first and is cleared below; a later one finds no member and is refused.
    member = await db.get(
        TripMember, (access.trip.id, user_id), populate_existing=True, with_for_update=True
    )
    if member is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Member not found")
    if member.role == "owner" and owners <= 1:
        raise conflict("A trip needs at least one owner")
    if await member_has_open_balance(db, access.trip.id, user_id):
        raise _MemberHasBudgetEntries()
    await clear_assignments(db, access.trip.id, user_id)
    await clear_travellers(db, access.trip.id, user_id)
    await delete_member_notes(db, access.trip.id, user_id)
    await clear_open_votes(db, access.trip.id, user_id)
    await absences.clear_member(db, access.trip.id, user_id)
    await revoke_member_feed(db, access.trip.id, user_id)
    await mark_removing(db, access.trip.id, user_id)
    await db.delete(member)
    await db.commit()


async def get_my_membership(db: AsyncSession, access: TripAccess) -> MyMembershipOut:
    membership = await db.get(TripMember, (access.trip.id, access.user.id))
    if membership is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Trip not found")
    return MyMembershipOut(role=membership.role, count_in_visited=membership.count_in_visited)


async def set_my_count_in_visited(
    db: AsyncSession, access: TripAccess, count_in_visited: bool
) -> MyMembershipOut:
    """Only my own row, only this flag; any role may set it."""
    membership = await db.get(TripMember, (access.trip.id, access.user.id))
    if membership is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Trip not found")
    membership.count_in_visited = count_in_visited
    await db.commit()
    return MyMembershipOut(role=membership.role, count_in_visited=membership.count_in_visited)
