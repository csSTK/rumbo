"""Registry of synced tables: one `SyncTable` entry per table.

An entry says which rows a user may see (`visible`), which of those a pull returns
(`changed`), how a row is serialized (`to_row`) and how a client write is applied. Writes reuse
the existing feature services (roles, contiguous positions, derived route legs), so sync cannot
bypass their rules. A table without a handler for an operation is read-only for clients for
that operation. A new synced table is one entry here, its row schema and its name in `TableName`.
"""

import uuid
from collections import Counter
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import datetime, timedelta
from typing import Any

from fastapi import HTTPException
from pydantic import StrictBool, TypeAdapter, ValidationError
from sqlalchemy import ColumnElement, Select, and_, or_, select, true
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.bookings import service as booking_service
from rumbo.bookings.models import Booking, TransportStatus
from rumbo.bookings.schemas import BookingCreate, BookingUpdate
from rumbo.budget import service as budget
from rumbo.budget.fx import get_rate_source
from rumbo.budget.models import Expense, Settlement
from rumbo.budget.schemas import ExpenseCreate, ExpenseUpdate, SettlementCreate
from rumbo.budget.splits import SplitError, allocate
from rumbo.checklist import service as checklist
from rumbo.checklist.models import ChecklistItem
from rumbo.checklist.schemas import ChecklistItemCreate, ChecklistItemUpdate
from rumbo.common.errors import CodedHTTPException
from rumbo.common.ratelimit import RateLimiter
from rumbo.integrations.routing import Router
from rumbo.journal import entries as journal
from rumbo.journal.models import JournalEntry
from rumbo.notes import service as private_notes
from rumbo.notes.models import PrivateNote
from rumbo.sync.schemas import (
    AnyRow,
    BookingRow,
    Bump,
    ChecklistItemRow,
    DayAbsenceRow,
    DayRow,
    ExpenseRow,
    JournalEntryRow,
    JournalEntryWrite,
    LodgingRow,
    LodgingWrite,
    PlaceCreate,
    PlaceRow,
    PrivateNoteRow,
    PrivateNoteWrite,
    RouteLegRow,
    SettlementRow,
    StayRow,
    StopRow,
    TransportStatusRow,
    TripRow,
    WishlistItemRow,
)
from rumbo.trips import absences
from rumbo.trips import itinerary_service as itinerary
from rumbo.trips import lodgings_service as lodgings
from rumbo.trips import service as trip_service
from rumbo.trips import stays_service as stays
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import (
    DayCreate,
    DayUpdate,
    LodgingUpdate,
    StayCreate,
    StayUpdate,
    StopCreate,
    StopUpdate,
)
from rumbo.trips.legs import live_leg_clause
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import (
    Day,
    DayAbsence,
    Lodging,
    Place,
    RouteLeg,
    Stay,
    Stop,
    Trip,
    TripMember,
)
from rumbo.trips.schemas import TripCreate, TripUpdate
from rumbo.wishlist import service as wishlist
from rumbo.wishlist.models import WishlistItem
from rumbo.wishlist.schemas import (
    WishlistItemCreate,
    WishlistItemUpdate,
    clean_name,
    clean_note,
)


class SyncRejected(CodedHTTPException):
    """A change that is not allowed or invalid; becomes a `rejected` result with `code`."""


@dataclass
class Ctx:
    db: AsyncSession
    user: User
    routing: Router
    # Per-app, per-user daily place-create budget (app.state.place_quota, see new_place_quota).
    place_quota: RateLimiter
    # Shared by all changes of one push request (a Ctx is built per change): per-request caps.
    counts: Counter[str] = field(default_factory=Counter)
    # `table:id` -> version of each row a change of this push is based on, read before the push
    # applied anything: a row still at that version only moved through this push (renumbering).
    start_versions: dict[str, int] = field(default_factory=dict)
    # The same rows as this push itself moved them (renumbering, detaching), see `_record_bumps`.
    expected_versions: dict[str, int] = field(default_factory=dict)
    # Rows other than the change's own that its handler moved: reported in the push answer.
    bumps: list[Bump] = field(default_factory=list)


Data = dict[str, Any]
TripIdOf = Callable[[Ctx, Any], Awaitable[uuid.UUID]]
Create = Callable[[Ctx, uuid.UUID, Data], Awaitable[None]]
Update = Callable[[Ctx, Any, TripAccess, Data], Awaitable[None]]
Delete = Callable[[Ctx, Any, TripAccess], Awaitable[None]]


@dataclass(frozen=True)
class SyncTable:
    name: str
    model: type[Any]
    to_row: Callable[[Any], AnyRow]
    # SQL predicate: rows of the user's trips.
    visible: Callable[[uuid.UUID], ColumnElement[bool]]
    # SQL predicate: visible rows to pull. `lo` None = everything; `full` = trips to send whole.
    changed: Callable[[uuid.UUID, datetime | None, set[uuid.UUID]], ColumnElement[bool]]
    # Keys of a client row's `data` that the server owns and silently drops.
    ignored: frozenset[str] = frozenset()
    # Shared across users (a cache): lookups are not scoped to the user's trips.
    shared: bool = False
    trip_id_of: TripIdOf | None = None
    create: Create | None = None
    update: Update | None = None
    delete: Delete | None = None
    # Brings a soft-deleted row back (a `restore` push, 'Keep mine' on a deleted row): flushes only
    # and raises `restore_impossible` when it cannot (deleted parent). None = no restore.
    restore: Delete | None = None
    delete_role: str = "editor"
    # Minimum role for an update (private notes: every member writes their own).
    update_role: str = "editor"
    # Does a client's `data` equal the stored row? Default: every sent key equals the row's JSON.
    # A table overrides it when `data` is not shaped like the row (expenses: shares).
    same: Callable[[Any, dict[str, Any], Data], bool] | None = None
    # Update only: does a sent value for `key` already equal the row's? Default: equal after the
    # row schema parsed it ('09:00' is '09:00:00'). A table overrides it for server-stamped keys.
    same_value: Callable[[Any, str, Any], bool] | None = None
    # Pull only: the row as this user receives it (default: `to_row`). Checklist items send other
    # members' private rows as blank tombstones, so a shared item turned private disappears.
    render: Callable[[Any, uuid.UUID], AnyRow] | None = None
    # Keys of an update that ask for an action and are not stored: they reach the handler even
    # when nothing else differs, and never make a change conflict on a stale base_version.
    directives: frozenset[str] = frozenset()
    # Keys sent along with another key that stay in an update although they equal the row's value:
    # {"position": "day_id"} keeps a stop's position when it also changes day (the move would
    # otherwise append it at the end of the target day).
    keep_with: Mapping[str, str] = field(default_factory=dict)
    # Applied to the pushed `data` before anything is compared or written, so create, update and
    # their retry checks all see what the server would store (wishlist: cleaned text). Values of
    # the wrong type pass through untouched, the schema still rejects them.
    normalize: Callable[[Data], Data] | None = None
    # Optional links to rows of the trip that are stored as null once their target is deleted.
    links: tuple[str, ...] = ()


# A pull reads rows changed since `cursor - PULL_OVERLAP` (jitter margin).
PULL_OVERLAP = timedelta(seconds=2)

_UUID = TypeAdapter(uuid.UUID)
_BOOL = TypeAdapter(StrictBool)
_MISSING = object()


def _uuid(data: Data, key: str) -> uuid.UUID:
    try:
        return _UUID.validate_python(data.pop(key))
    except KeyError, ValidationError:
        raise SyncRejected(422, "invalid", f"{key} must be a UUID") from None


def _member_trips(user_id: uuid.UUID) -> Select[Any]:
    return select(TripMember.trip_id).where(TripMember.user_id == user_id)


def _live_member_trips(user_id: uuid.UUID) -> Select[Any]:
    """Trips of the user that are not soft-deleted (a deleted trip's wishlist is not sent)."""
    return (
        select(TripMember.trip_id)
        .join(Trip, Trip.id == TripMember.trip_id)
        .where(TripMember.user_id == user_id, Trip.deleted_at.is_(None))
    )


def _days_of(trips: Select[Any] | set[uuid.UUID]) -> Select[Any]:
    return select(Day.id).where(Day.trip_id.in_(trips))


def _fresh(model: Any, lo: datetime | None, extra: ColumnElement[bool]) -> ColumnElement[bool]:
    return true() if lo is None else or_(model.updated_at > lo, extra)


# --- optional links that may point at a row someone else deleted meanwhile ---


def _deleted_in_trip(key: str, id: uuid.UUID, trip_id: uuid.UUID) -> Select[Any]:
    """Selects the row behind the link `key` only if it belongs to the trip and is deleted."""
    if key == "day_id":
        return select(Day.id).where(
            Day.id == id, Day.trip_id == trip_id, Day.deleted_at.is_not(None)
        )
    if key == "booking_id":
        return select(Booking.id).where(
            Booking.id == id, Booking.trip_id == trip_id, Booking.deleted_at.is_not(None)
        )
    return (
        select(Stop.id)
        .join(Day, Day.id == Stop.day_id)
        .where(
            Stop.id == id,
            Day.trip_id == trip_id,
            or_(Stop.deleted_at.is_not(None), Day.deleted_at.is_not(None)),
        )
    )


async def _drop_deleted_links(ctx: Ctx, trip_id: uuid.UUID, data: Data, *keys: str) -> None:
    """A client that was offline may still link to a row of this trip that is deleted by now: the
    link is stored as null, like a day's `lodging_id`, so the rest of the row is not lost. Every
    other value (unknown, of another trip, malformed) is left for the service to refuse. Only
    sync does this; REST callers are online and get the error. Call after the role check."""
    for key in keys:
        if data.get(key) is None:
            continue
        try:
            id = _UUID.validate_python(data[key])
        except ValidationError:
            continue
        # The deletes take the trip lock too: none can slip in between this check and the write.
        await lock_trip(ctx.db, trip_id)
        if await ctx.db.scalar(_deleted_in_trip(key, id, trip_id)) is not None:
            data[key] = None


async def without_dead_links(ctx: Ctx, table: SyncTable, row: Any, data: Data) -> Data:
    """For a retried create: a sent link the row does not carry counts as matching only if it
    points at a deleted row of the trip (the first try stored null for it). A live, unknown or
    foreign one stays in `data`, so the retry is not taken for the same create."""
    missing = [k for k in table.links if getattr(row, k) is None and data.get(k) is not None]
    if not missing:
        return data
    out = dict(data)
    await _drop_deleted_links(ctx, await table.trip_id_of(ctx, row), out, *missing)  # type: ignore[misc]
    return out


# --- trips ---


def _trip_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return Trip.id.in_(_member_trips(uid))


def _trip_changed(uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]) -> ColumnElement[bool]:
    return and_(_trip_visible(uid), _fresh(Trip, lo, Trip.id.in_(full)))


async def _trip_id_of_trip(ctx: Ctx, row: Trip) -> uuid.UUID:
    return row.id


async def _create_trip(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    await trip_service.create_trip(ctx.db, ctx.user, TripCreate(id=id, **data))


async def _update_trip(ctx: Ctx, row: Trip, access: TripAccess, data: Data) -> None:
    await trip_service.update_trip(
        ctx.db, access, TripUpdate(**data), ctx.routing, get_rate_source()
    )


async def _delete_trip(ctx: Ctx, row: Trip, access: TripAccess) -> None:
    await trip_service.delete_trip(ctx.db, access)


# --- days ---


def _day_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return Day.trip_id.in_(_member_trips(uid))


def _day_changed(uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]) -> ColumnElement[bool]:
    return and_(_day_visible(uid), _fresh(Day, lo, Day.trip_id.in_(full)))


async def _trip_id_of_day(ctx: Ctx, row: Day) -> uuid.UUID:
    return row.trip_id


async def _create_day(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    trip_id = _uuid(data, "trip_id")
    data.pop("overnight_stop_id", None)  # a new day has no stops yet; set it with an update
    access = await _access(ctx, trip_id, "editor")
    lodging_id = await _day_lodging(ctx, trip_id, data)
    await itinerary.create_day(
        ctx.db, access, ctx.routing, DayCreate(id=id, **data), lodging_id=lodging_id
    )


def _day_same(row: Day, current: dict[str, Any], data: Data) -> bool:
    """A retried create is a no-op. A `lodging_id` the day does not carry is tolerated when the
    day has none: the lodging was deleted since (the create stored null)."""
    return all(
        current.get(k, _MISSING) == v or (k == "lodging_id" and row.lodging_id is None)
        for k, v in data.items()
        if k != "position"
    )


async def _day_lodging(ctx: Ctx, trip_id: uuid.UUID, data: Data) -> uuid.UUID | None:
    """Consume `lodging_id` from a day's data: a live lodging of the trip stays, a since-deleted
    one is dropped (stored as null), a foreign or unknown one is rejected."""
    raw = data.pop("lodging_id", None)
    if raw is None:
        return None
    try:
        lodging_id = _UUID.validate_python(raw)
    except ValidationError:
        raise SyncRejected(422, "invalid", "lodging_id must be a UUID") from None
    try:
        return await lodgings.resolve_day_lodging(ctx.db, trip_id, lodging_id)
    except HTTPException as error:
        raise SyncRejected(error.status_code, "invalid", str(error.detail)) from None


async def _update_day(ctx: Ctx, row: Day, access: TripAccess, data: Data) -> None:
    if "trip_id" in data:
        raise SyncRejected(422, "invalid", "A day cannot move to another trip")
    if data.get("lodging_id") is not None:
        data["lodging_id"] = await _day_lodging(ctx, row.trip_id, data)
    await itinerary.update_day(ctx.db, access, ctx.routing, row.id, DayUpdate(**data))


async def _delete_day(ctx: Ctx, row: Day, access: TripAccess) -> None:
    await itinerary.delete_day(ctx.db, access, ctx.routing, row.id)


# --- stays (the row only: clients send the stay's days as their own rows with `stay_id`) ---


def _stay_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return Stay.trip_id.in_(_member_trips(uid))


def _stay_changed(uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]) -> ColumnElement[bool]:
    return and_(_stay_visible(uid), _fresh(Stay, lo, Stay.trip_id.in_(full)))


async def _trip_id_of_stay(ctx: Ctx, row: Stay) -> uuid.UUID:
    return row.trip_id


async def _create_stay(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    trip_id = _uuid(data, "trip_id")
    access = await _access(ctx, trip_id, "editor")
    await stays.create_stay(ctx.db, access, ctx.routing, StayCreate(id=id, **data), days=False)


async def _update_stay(ctx: Ctx, row: Stay, access: TripAccess, data: Data) -> None:
    if "trip_id" in data:
        raise SyncRejected(422, "invalid", "A stay cannot move to another trip")
    move_days = _BOOL.validate_python(data.pop("move_days", False))
    await stays.update_stay(
        ctx.db,
        access,
        ctx.routing,
        row.id,
        StayUpdate(**data),
        days=False,
        move_days=move_days,
    )


async def _delete_stay(ctx: Ctx, row: Stay, access: TripAccess) -> None:
    # Days stay (detached); the client deletes the ones it wants gone as separate changes.
    await stays.delete_stay(ctx.db, access, ctx.routing, row.id, delete_days=False)


# --- lodgings (the row only: clients send the lodging's days as day rows with `lodging_id`) ---


def _lodging_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return Lodging.trip_id.in_(_member_trips(uid))


def _lodging_changed(
    uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]
) -> ColumnElement[bool]:
    return and_(_lodging_visible(uid), _fresh(Lodging, lo, Lodging.trip_id.in_(full)))


async def _trip_id_of_lodging(ctx: Ctx, row: Lodging) -> uuid.UUID:
    return row.trip_id


async def _create_lodging(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    trip_id = _uuid(data, "trip_id")
    access = await _access(ctx, trip_id, "editor")
    await _drop_deleted_links(ctx, trip_id, data, "booking_id")
    body = LodgingWrite(**data)
    await lodgings.create_lodging_row(
        ctx.db, access, id=id, place_id=body.place_id, notes=body.notes, booking_id=body.booking_id
    )


async def _update_lodging(ctx: Ctx, row: Lodging, access: TripAccess, data: Data) -> None:
    if "trip_id" in data:
        raise SyncRejected(422, "invalid", "A lodging cannot move to another trip")
    await _drop_deleted_links(ctx, row.trip_id, data, "booking_id")
    LodgingWrite.model_validate({"place_id": row.place_id, **data})  # rejects unknown keys
    await lodgings.update_lodging(ctx.db, access, row.id, LodgingUpdate(**data))


async def _delete_lodging(ctx: Ctx, row: Lodging, access: TripAccess) -> None:
    # Its days are detached; the client deletes the ones it wants gone as separate changes.
    await lodgings.delete_lodging(ctx.db, access, row.id)


# --- stops ---


def _stop_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return Stop.day_id.in_(_days_of(_member_trips(uid)))


def _stop_changed(uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]) -> ColumnElement[bool]:
    return and_(_stop_visible(uid), _fresh(Stop, lo, Stop.day_id.in_(_days_of(full))))


async def _trip_id_of_stop(ctx: Ctx, row: Stop) -> uuid.UUID:
    trip_id = await ctx.db.scalar(select(Day.trip_id).where(Day.id == row.day_id))
    if trip_id is None:
        raise SyncRejected(404, "not_found", "Day not found")
    return trip_id


async def _create_stop(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    day_id = _uuid(data, "day_id")
    trip_id = await ctx.db.scalar(select(Day.trip_id).where(Day.id == day_id))
    if trip_id is None:
        raise SyncRejected(404, "not_found", "Day not found")
    access = await _access(ctx, trip_id, "editor")
    await itinerary.create_stop(ctx.db, access, ctx.routing, day_id, StopCreate(id=id, **data))


async def _update_stop(ctx: Ctx, row: Stop, access: TripAccess, data: Data) -> None:
    await itinerary.update_stop(ctx.db, access, ctx.routing, row.id, StopUpdate(**data))


async def _delete_stop(ctx: Ctx, row: Stop, access: TripAccess) -> None:
    await itinerary.delete_stop(ctx.db, access, ctx.routing, row.id)


def _cannot_restore(error: HTTPException) -> SyncRejected:
    """A restore the service refused (deleted parent, booking taken) is `restore_impossible`."""
    return SyncRejected(409, "restore_impossible", "This row cannot be restored")


async def _restore_stop(ctx: Ctx, row: Stop, access: TripAccess) -> None:
    try:
        await itinerary.restore_stop(ctx.db, access, ctx.routing, row.id)
    except HTTPException as error:
        raise _cannot_restore(error) from None


# --- places (shared cache: clients may add their own, never edit) ---


def _place_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    used = select(Stop.place_id).where(Stop.day_id.in_(_days_of(_member_trips(uid))))
    # A trip's destination travels with the trip even before any stop uses it.
    destination = select(Trip.destination_place_id).where(
        Trip.id.in_(_member_trips(uid)), Trip.destination_place_id.is_not(None)
    )
    origin = select(Trip.origin_place_id).where(
        Trip.id.in_(_member_trips(uid)), Trip.origin_place_id.is_not(None)
    )
    in_stays = select(Stay.place_id).where(Stay.trip_id.in_(_member_trips(uid)))
    in_lodgings = select(Lodging.place_id).where(Lodging.trip_id.in_(_member_trips(uid)))
    # Places of live wishlist items travel with the trip.
    in_wishlist = select(WishlistItem.place_id).where(
        WishlistItem.trip_id.in_(_live_member_trips(uid)), WishlistItem.deleted_at.is_(None)
    )
    # Places of a transport booking (airports, stations) travel with the booking.
    live_bookings = and_(Booking.trip_id.in_(_member_trips(uid)), Booking.deleted_at.is_(None))
    in_bookings_start = select(Booking.start_place_id).where(
        live_bookings, Booking.start_place_id.is_not(None)
    )
    in_bookings_end = select(Booking.end_place_id).where(
        live_bookings, Booking.end_place_id.is_not(None)
    )
    return or_(
        Place.id.in_(in_bookings_start),
        Place.id.in_(in_bookings_end),
        Place.id.in_(used),
        Place.id.in_(destination),
        Place.id.in_(origin),
        Place.id.in_(in_stays),
        Place.id.in_(in_lodgings),
        Place.id.in_(in_wishlist),
    )


def _place_changed(
    uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]
) -> ColumnElement[bool]:
    # A place also counts as changed when a stop starts referencing it, even if the place is old.
    newly_used = select(Stop.place_id).where(
        or_(Stop.updated_at > lo if lo is not None else true(), Stop.day_id.in_(_days_of(full)))
    )
    # Same for a destination set or changed since the last pull, or on a trip sent whole.
    newly_destined = select(Trip.destination_place_id).where(
        or_(Trip.updated_at > lo if lo is not None else true(), Trip.id.in_(full)),
        Trip.destination_place_id.is_not(None),
    )
    newly_origin = select(Trip.origin_place_id).where(
        or_(Trip.updated_at > lo if lo is not None else true(), Trip.id.in_(full)),
        Trip.origin_place_id.is_not(None),
    )
    newly_stayed = select(Stay.place_id).where(
        or_(Stay.updated_at > lo if lo is not None else true(), Stay.trip_id.in_(full))
    )
    newly_lodged = select(Lodging.place_id).where(
        or_(Lodging.updated_at > lo if lo is not None else true(), Lodging.trip_id.in_(full))
    )
    newly_wished = select(WishlistItem.place_id).where(
        or_(
            WishlistItem.updated_at > lo if lo is not None else true(),
            WishlistItem.trip_id.in_(full),
        ),
        WishlistItem.deleted_at.is_(None),
    )
    booking_fresh = and_(
        or_(Booking.updated_at > lo if lo is not None else true(), Booking.trip_id.in_(full)),
        Booking.deleted_at.is_(None),
    )
    newly_booked_start = select(Booking.start_place_id).where(
        booking_fresh, Booking.start_place_id.is_not(None)
    )
    newly_booked_end = select(Booking.end_place_id).where(
        booking_fresh, Booking.end_place_id.is_not(None)
    )
    return and_(
        _place_visible(uid),
        _fresh(
            Place,
            lo,
            or_(
                Place.id.in_(newly_booked_start),
                Place.id.in_(newly_booked_end),
                Place.id.in_(newly_used),
                Place.id.in_(newly_destined),
                Place.id.in_(newly_origin),
                Place.id.in_(newly_stayed),
                Place.id.in_(newly_lodged),
                Place.id.in_(newly_wished),
            ),
        ),
    )


def _place_normalize(data: Data) -> Data:
    out = dict(data)
    for key in ("name", "address", "category"):
        if key in out:
            out[key] = clean_name(out[key])
    return out


def _place_row(place: Place) -> PlaceRow:
    longitude, latitude = place.location
    return PlaceRow(
        id=place.id,
        version=place.version,
        created_at=place.created_at,
        updated_at=place.updated_at,
        deleted_at=place.deleted_at,
        name=place.name,
        longitude=longitude,
        latitude=latitude,
        address=place.address,
        country_code=place.country_code,
        timezone=place.timezone,
        category=place.category,
        opening_hours=place.opening_hours,
        price_hint_minor=place.price_hint_minor,
        price_hint_currency=place.price_hint_currency,
        bbox=place.bbox,
    )


# Places are a shared table with no creator column, so the quota counts creates by the pushing
# user in memory (per process: enough for the single-instance deploy, resets on restart; a
# per-row count would need a migration). Idempotent retries never reach `_create_place`.
PLACES_PER_REQUEST = 50
PLACES_PER_DAY = 200
_DAY_SECONDS = 24 * 60 * 60


def new_place_quota() -> RateLimiter:
    """The place-create limiter; one per app (created in main.create_app, passed on each push)."""
    return RateLimiter(PLACES_PER_DAY, _DAY_SECONDS)


async def _create_place(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    body = PlaceCreate(**data)
    if ctx.counts["places"] >= PLACES_PER_REQUEST:
        raise SyncRejected(429, "place_limit", "Too many places created in one sync")
    if not ctx.place_quota.allow(str(ctx.user.id)):
        raise SyncRejected(429, "place_quota", "Daily limit for creating places reached")
    ctx.counts["places"] += 1
    values = body.model_dump(exclude={"longitude", "latitude"})
    ctx.db.add(Place(id=id, location=(body.longitude, body.latitude), **values))
    try:
        await ctx.db.commit()
    except IntegrityError:
        await ctx.db.rollback()
        raise SyncRejected(409, "id_taken", "A place with this id already exists") from None


# --- bookings ---


def _booking_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return Booking.trip_id.in_(_member_trips(uid))


def _booking_changed(
    uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]
) -> ColumnElement[bool]:
    return and_(_booking_visible(uid), _fresh(Booking, lo, Booking.trip_id.in_(full)))


async def _trip_id_of_booking(ctx: Ctx, row: Booking) -> uuid.UUID:
    return row.trip_id


async def _create_booking(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    trip_id = _uuid(data, "trip_id")
    access = await _access(ctx, trip_id, "editor")
    await _drop_deleted_links(ctx, trip_id, data, "stop_id")
    await booking_service.create_booking(ctx.db, access, BookingCreate(id=id, **data))


async def _update_booking(ctx: Ctx, row: Booking, access: TripAccess, data: Data) -> None:
    if "trip_id" in data and _uuid(data, "trip_id") != row.trip_id:
        raise SyncRejected(422, "invalid", "A booking cannot move to another trip")
    await _drop_deleted_links(ctx, row.trip_id, data, "stop_id")
    await booking_service.update_booking(ctx.db, access, row.id, BookingUpdate(**data))


def _booking_same(row: Booking, current: dict[str, Any], data: Data) -> bool:
    # Travellers are a set: a resend in another order is the same row.
    return all(
        {str(x) for x in v} == {str(x) for x in row.traveller_ids}
        if k == "traveller_ids" and isinstance(v, list)
        else current.get(k, _MISSING) == v
        for k, v in data.items()
    )


async def _delete_booking(ctx: Ctx, row: Booking, access: TripAccess) -> None:
    await booking_service.delete_booking(ctx.db, access, row.id)


async def _restore_booking(ctx: Ctx, row: Booking, access: TripAccess) -> None:
    try:
        await booking_service.restore_booking(ctx.db, access, row.id)
    except HTTPException as error:
        raise _cannot_restore(error) from None


# --- expenses (each row carries its full share list; shares are replaced as a whole) ---


def _expense_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return Expense.trip_id.in_(_member_trips(uid))


def _expense_changed(
    uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]
) -> ColumnElement[bool]:
    return and_(_expense_visible(uid), _fresh(Expense, lo, Expense.trip_id.in_(full)))


async def _trip_id_of_expense(ctx: Ctx, row: Expense) -> uuid.UUID:
    return row.trip_id


async def _create_expense(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    trip_id = _uuid(data, "trip_id")
    access = await _access(ctx, trip_id, "editor")
    await _drop_deleted_links(ctx, trip_id, data, "day_id", "booking_id")
    await budget.create_expense(ctx.db, access, ExpenseCreate(id=id, **data), get_rate_source())


def _shares_match(row: Expense, sent: Any, method: Any = None) -> bool:
    """Do the sent shares describe exactly the stored ones? Prefers "not same" (a harmless
    version bump) over dropping an edit.

    Accepts the pulled form (`share_minor`) and the input form (`weight` / `amount_minor`).
    A different `split_method` never matches. An empty equal list means "all members" and is
    never treated as matching (the update runs; replace-all is idempotent). Exact amounts are
    in the expense's own currency, so they are re-allocated to the stored total the way the
    service does and compared with the stored shares."""
    if method is not None and method != row.split_method:
        return False
    if not isinstance(sent, list) or not all(isinstance(s, dict) for s in sent):
        return False
    if len(sent) != len(row.shares):
        return False
    stored = {str(s.user_id): s for s in row.shares}
    if len(stored) != len(sent) or {str(i.get("user_id")) for i in sent} != set(stored):
        return False
    if all("share_minor" in i for i in sent):
        return all(
            i["share_minor"] == stored[str(i["user_id"])].share_minor
            and i.get("weight") == stored[str(i["user_id"])].weight
            for i in sent
        )
    if row.split_method == "exact":
        if any(i.get("amount_minor") is None or i.get("weight") is not None for i in sent):
            return False
        try:
            expected = allocate(
                row.amount_trip_minor,
                {
                    s.user_id: int(i["amount_minor"])
                    for i in sent
                    for s in [stored[str(i["user_id"])]]
                },
                row.paid_by_user_id,
            )
        except SplitError, ValueError, TypeError:
            return False
        return all(expected[s.user_id] == s.share_minor for s in row.shares)
    return all(
        i.get("weight") == stored[str(i["user_id"])].weight and i.get("amount_minor") is None
        for i in sent
    )


def _expense_same(row: Expense, current: dict[str, Any], data: Data) -> bool:
    return all(
        _shares_match(row, v, data.get("split_method"))
        if k == "shares"
        else current.get(k, _MISSING) == v
        for k, v in data.items()
    )


async def _update_expense(ctx: Ctx, row: Expense, access: TripAccess, data: Data) -> None:
    if "trip_id" in data:
        raise SyncRejected(422, "invalid", "An expense cannot move to another trip")
    # Resent shares may only be dropped when the money is untouched: otherwise they describe
    # the NEW total and the service validates them against it.
    money_changed = bool(data.keys() & {"amount_minor", "currency", "spent_on"})
    if (
        "shares" in data
        and not money_changed
        and _shares_match(row, data["shares"], data.get("split_method"))
    ):
        del data["shares"]
        if not data:
            return
    await _drop_deleted_links(ctx, row.trip_id, data, "day_id", "booking_id")
    await budget.update_expense(ctx.db, access, row.id, ExpenseUpdate(**data), get_rate_source())


async def _delete_expense(ctx: Ctx, row: Expense, access: TripAccess) -> None:
    await budget.delete_expense(ctx.db, access, row.id)


async def _restore_expense(ctx: Ctx, row: Expense, access: TripAccess) -> None:
    try:
        await budget.restore_expense(ctx.db, access, row.id)
    except HTTPException as error:
        raise _cannot_restore(error) from None


# --- settlements (immutable for clients: create and soft delete; no update) ---


def _settlement_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return Settlement.trip_id.in_(_member_trips(uid))


def _settlement_changed(
    uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]
) -> ColumnElement[bool]:
    return and_(_settlement_visible(uid), _fresh(Settlement, lo, Settlement.trip_id.in_(full)))


async def _trip_id_of_settlement(ctx: Ctx, row: Settlement) -> uuid.UUID:
    return row.trip_id


async def _create_settlement(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    trip_id = _uuid(data, "trip_id")
    access = await _access(ctx, trip_id, "editor")
    await budget.create_settlement(ctx.db, access, SettlementCreate(id=id, **data))


async def _delete_settlement(ctx: Ctx, row: Settlement, access: TripAccess) -> None:
    await budget.delete_settlement(ctx.db, access, row.id)


# --- checklist items (checked_at / checked_by are server-stamped; clients send checked or not) ---


def _checklist_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    # a blanked row of a removed member's never-shared private item (private_user_id NULL, never
    # ever_shared) was never on another device: it is no tombstone for anybody
    return and_(
        ChecklistItem.trip_id.in_(_member_trips(uid)),
        checklist.visible_to(uid),
        or_(ChecklistItem.ever_shared.is_(True), ChecklistItem.private_user_id.is_not(None)),
    )


def _checklist_changed(
    uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]
) -> ColumnElement[bool]:
    """Visible rows plus, on a delta pull, other members' private rows that were ever shared and
    changed since `lo`: `_checklist_render` blanks them, which tombstones an item that turned
    private. A never-shared private item sends nobody else anything. `created_at` must not be
    compared with the cursor: an open transaction holds it back behind items already pulled."""
    mine = and_(_checklist_visible(uid), _fresh(ChecklistItem, lo, ChecklistItem.trip_id.in_(full)))
    if lo is None:
        return mine
    foreign = and_(
        ChecklistItem.trip_id.in_(_member_trips(uid)),
        ChecklistItem.private_user_id.is_not(None),
        ChecklistItem.private_user_id != uid,
        ChecklistItem.updated_at > lo,
        # only an item that was ever shared can sit on another member's device
        ChecklistItem.ever_shared.is_(True),
    )
    return or_(mine, foreign)


def _checklist_render(row: ChecklistItem, uid: uuid.UUID) -> AnyRow:
    out = ChecklistItemRow.model_validate(row)
    if row.private_user_id is None or row.private_user_id == uid:
        return out
    return out.model_copy(
        update={
            "title": "",
            "category": None,
            "quantity": None,
            "assignee_user_id": None,
            "checked_at": None,
            "checked_by_user_id": None,
            "private_user_id": None,
            "deleted_at": row.deleted_at or row.updated_at,
        }
    )


async def _trip_id_of_checklist(ctx: Ctx, row: ChecklistItem) -> uuid.UUID:
    return row.trip_id


async def _create_checklist(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    trip_id = _uuid(data, "trip_id")
    # Viewers may create their own private items; the service rejects shared ones for them.
    access = await _access(ctx, trip_id, "viewer")
    await checklist.create_item(ctx.db, access, ChecklistItemCreate(id=id, **data))


def _checklist_same(row: ChecklistItem, current: dict[str, Any], data: Data) -> bool:
    """A retried create matches when the content is the same; for `checked_at` only checked or
    not counts (the stored time is the server's, not the client's)."""
    return all(
        (v is not None) == (row.checked_at is not None)
        if k == "checked_at"
        else current.get(k, _MISSING) == v
        for k, v in data.items()
        if k != "position"
    )


def _checklist_same_value(row: ChecklistItem, key: str, value: Any) -> bool:
    """Only checked or not counts for `checked_at` (the stored time is the server's)."""
    return (value is not None) == (row.checked_at is not None)


async def _update_checklist(ctx: Ctx, row: ChecklistItem, access: TripAccess, data: Data) -> None:
    if "trip_id" in data:
        raise SyncRejected(422, "invalid", "A checklist item cannot move to another trip")
    await checklist.update_item(ctx.db, access, row.id, ChecklistItemUpdate(**data))


async def _delete_checklist(ctx: Ctx, row: ChecklistItem, access: TripAccess) -> None:
    await checklist.delete_item(ctx.db, access, row.id)


# --- wishlist items (added_by is the creator, set by the server; the place is fixed) ---


def _wishlist_normalize(data: Data) -> Data:
    out = dict(data)
    if "note" in out:
        out["note"] = clean_note(out["note"])
    if "category" in out:
        out["category"] = clean_name(out["category"])
    return out


def _wishlist_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return WishlistItem.trip_id.in_(_live_member_trips(uid))


def _wishlist_changed(
    uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]
) -> ColumnElement[bool]:
    return and_(_wishlist_visible(uid), _fresh(WishlistItem, lo, WishlistItem.trip_id.in_(full)))


async def _trip_id_of_wishlist(ctx: Ctx, row: WishlistItem) -> uuid.UUID:
    return row.trip_id


async def _create_wishlist(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    trip_id = _uuid(data, "trip_id")
    access = await _access(ctx, trip_id, "editor")
    await wishlist.create_item(ctx.db, access, WishlistItemCreate(id=id, **data))


async def _update_wishlist(ctx: Ctx, row: WishlistItem, access: TripAccess, data: Data) -> None:
    if "trip_id" in data:
        raise SyncRejected(422, "invalid", "A wishlist item cannot move to another trip")
    if "place_id" in data:
        raise SyncRejected(422, "invalid", "The place of a wishlist item cannot change")
    await wishlist.update_item(ctx.db, access, row.id, WishlistItemUpdate(**data))


async def _delete_wishlist(ctx: Ctx, row: WishlistItem, access: TripAccess) -> None:
    await wishlist.delete_item(ctx.db, access, row.id)


async def _restore_wishlist(ctx: Ctx, row: WishlistItem, access: TripAccess) -> None:
    try:
        await wishlist.restore_item(ctx.db, access, row.id)
    except HTTPException as error:
        raise _cannot_restore(error) from None


# --- journal entries (author = creator, set by the server; text only) ---


def _journal_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return JournalEntry.day_id.in_(_days_of(_member_trips(uid)))


def _journal_changed(
    uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]
) -> ColumnElement[bool]:
    return and_(
        _journal_visible(uid), _fresh(JournalEntry, lo, JournalEntry.day_id.in_(_days_of(full)))
    )


async def _trip_id_of_journal(ctx: Ctx, row: JournalEntry) -> uuid.UUID:
    trip_id = await ctx.db.scalar(select(Day.trip_id).where(Day.id == row.day_id))
    if trip_id is None:
        raise SyncRejected(404, "not_found", "Day not found")
    return trip_id


async def _create_journal(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    day_id = _uuid(data, "day_id")
    trip_id = await ctx.db.scalar(select(Day.trip_id).where(Day.id == day_id))
    if trip_id is None:
        raise SyncRejected(404, "not_found", "Day not found")
    access = await _access(ctx, trip_id, "editor")
    body = JournalEntryWrite(**data)
    await journal.create_entry(ctx.db, access, id, day_id, body.text)


def _journal_same(row: JournalEntry, current: dict[str, Any], data: Data) -> bool:
    """A retried create matches when the (trimmed) text and the day are the same."""
    return all(
        (v.strip() if k == "text" and isinstance(v, str) else v) == current.get(k, _MISSING)
        for k, v in data.items()
    )


async def _update_journal(ctx: Ctx, row: JournalEntry, access: TripAccess, data: Data) -> None:
    if "day_id" in data:
        raise SyncRejected(422, "invalid", "A journal entry cannot move to another day")
    body = JournalEntryWrite(**data)
    await journal.update_entry(ctx.db, access, row.id, body.text)


async def _delete_journal(ctx: Ctx, row: JournalEntry, access: TripAccess) -> None:
    await journal.delete_entry(ctx.db, access, row.id)


# --- private notes (author only: pulls and lookups never see another member's note) ---


def _note_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return and_(PrivateNote.author_user_id == uid, PrivateNote.trip_id.in_(_member_trips(uid)))


def _note_changed(uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]) -> ColumnElement[bool]:
    return and_(_note_visible(uid), _fresh(PrivateNote, lo, PrivateNote.trip_id.in_(full)))


async def _trip_id_of_note(ctx: Ctx, row: PrivateNote) -> uuid.UUID:
    return row.trip_id


def _opt_uuid(data: Data, key: str) -> uuid.UUID | None:
    return None if data.get(key) is None else _uuid(data, key)


async def _create_note(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    trip_id = _uuid(data, "trip_id")
    day_id = _opt_uuid(data, "day_id")
    stop_id = _opt_uuid(data, "stop_id")
    data.pop("day_id", None)
    data.pop("stop_id", None)
    access = await _access(ctx, trip_id, "viewer")
    body = PrivateNoteWrite(**data)
    await private_notes.create_note(ctx.db, access, id, body.text, day_id, stop_id)


def _note_same(row: PrivateNote, current: dict[str, Any], data: Data) -> bool:
    """A retried create matches when the (trimmed) text and the target are the same."""
    return all(
        (v.strip() if k == "text" and isinstance(v, str) else v) == current.get(k, _MISSING)
        for k, v in data.items()
    )


async def _update_note(ctx: Ctx, row: PrivateNote, access: TripAccess, data: Data) -> None:
    if data.keys() & {"trip_id", "day_id", "stop_id"}:
        raise SyncRejected(422, "invalid", "A note cannot move to another target")
    body = PrivateNoteWrite(**data)
    await private_notes.update_note(ctx.db, access, row.id, body.text)


async def _delete_note(ctx: Ctx, row: PrivateNote, access: TripAccess) -> None:
    await private_notes.delete_note(ctx.db, access, row.id)


# --- day absences (editors and owners write for any member; rows are immutable) ---


def _absence_visible(uid: uuid.UUID) -> ColumnElement[bool]:
    return DayAbsence.trip_id.in_(_member_trips(uid))


def _absence_changed(
    uid: uuid.UUID, lo: datetime | None, full: set[uuid.UUID]
) -> ColumnElement[bool]:
    return and_(_absence_visible(uid), _fresh(DayAbsence, lo, DayAbsence.trip_id.in_(full)))


async def _trip_id_of_absence(ctx: Ctx, row: DayAbsence) -> uuid.UUID:
    return row.trip_id


async def _create_absence(ctx: Ctx, id: uuid.UUID, data: Data) -> None:
    trip_id = _uuid(data, "trip_id")
    day_id = _uuid(data, "day_id")
    user_id = _uuid(data, "user_id")
    access = await _access(ctx, trip_id, "editor")
    await absences.create_absence(ctx.db, access, id, day_id, user_id)


async def _update_absence(ctx: Ctx, row: DayAbsence, access: TripAccess, data: Data) -> None:
    raise SyncRejected(
        422, "invalid", "An absence cannot be edited; delete it and create a new one"
    )


async def _delete_absence(ctx: Ctx, row: DayAbsence, access: TripAccess) -> None:
    await absences.delete_absence(ctx.db, access, row.id)


# --- shared helpers ---


async def _access(ctx: Ctx, trip_id: uuid.UUID, min_role: str) -> TripAccess:
    from rumbo.trips.access import get_trip_access

    return await get_trip_access(ctx.db, ctx.user, trip_id, min_role)


TABLES: dict[str, SyncTable] = {
    t.name: t
    for t in (
        SyncTable(
            "trips",
            Trip,
            TripRow.model_validate,
            _trip_visible,
            _trip_changed,
            ignored=frozenset({"role", "fuel_price_trip", "fuel_price_rate_date"}),
            trip_id_of=_trip_id_of_trip,
            create=_create_trip,
            update=_update_trip,
            delete=_delete_trip,
            delete_role="owner",
        ),
        SyncTable(
            "places",
            Place,
            _place_row,
            _place_visible,
            _place_changed,
            shared=True,
            normalize=_place_normalize,
            create=_create_place,
        ),
        SyncTable(
            "stays",
            Stay,
            StayRow.model_validate,
            _stay_visible,
            _stay_changed,
            trip_id_of=_trip_id_of_stay,
            create=_create_stay,
            update=_update_stay,
            delete=_delete_stay,
            directives=frozenset({"move_days"}),
        ),
        SyncTable(
            "lodgings",
            Lodging,
            LodgingRow.model_validate,
            _lodging_visible,
            _lodging_changed,
            trip_id_of=_trip_id_of_lodging,
            create=_create_lodging,
            update=_update_lodging,
            delete=_delete_lodging,
            links=("booking_id",),
        ),
        SyncTable(
            "days",
            Day,
            DayRow.model_validate,
            _day_visible,
            _day_changed,
            trip_id_of=_trip_id_of_day,
            same=_day_same,
            create=_create_day,
            update=_update_day,
            delete=_delete_day,
        ),
        SyncTable(
            "stops",
            Stop,
            StopRow.model_validate,
            _stop_visible,
            _stop_changed,
            ignored=frozenset({"source"}),
            keep_with={"position": "day_id", "hours_confirmed_for": "place_id"},
            trip_id_of=_trip_id_of_stop,
            create=_create_stop,
            update=_update_stop,
            delete=_delete_stop,
            restore=_restore_stop,
        ),
        SyncTable(
            "bookings",
            Booking,
            BookingRow.from_model,
            _booking_visible,
            _booking_changed,
            # Server-owned: the attachment is only ever set through the upload endpoint.
            ignored=frozenset({"attachment_key", "has_attachment", "attachment_version", "source"}),
            same=_booking_same,
            links=("stop_id",),
            trip_id_of=_trip_id_of_booking,
            create=_create_booking,
            update=_update_booking,
            delete=_delete_booking,
            restore=_restore_booking,
        ),
        SyncTable(
            "expenses",
            Expense,
            ExpenseRow.model_validate,
            _expense_visible,
            _expense_changed,
            ignored=frozenset({"amount_trip_minor", "fx_rate"}),
            same=_expense_same,
            links=("day_id", "booking_id"),
            trip_id_of=_trip_id_of_expense,
            create=_create_expense,
            update=_update_expense,
            delete=_delete_expense,
            restore=_restore_expense,
        ),
        SyncTable(
            "settlements",
            Settlement,
            SettlementRow.model_validate,
            _settlement_visible,
            _settlement_changed,
            ignored=frozenset({"currency"}),
            trip_id_of=_trip_id_of_settlement,
            create=_create_settlement,
            delete=_delete_settlement,
        ),
        SyncTable(
            "checklist_items",
            ChecklistItem,
            ChecklistItemRow.model_validate,
            _checklist_visible,
            _checklist_changed,
            ignored=frozenset({"checked_by_user_id", "private_user_id"}),
            same=_checklist_same,
            same_value=_checklist_same_value,
            render=_checklist_render,
            update_role="viewer",
            delete_role="viewer",
            trip_id_of=_trip_id_of_checklist,
            create=_create_checklist,
            update=_update_checklist,
            delete=_delete_checklist,
        ),
        SyncTable(
            "wishlist_items",
            WishlistItem,
            WishlistItemRow.model_validate,
            _wishlist_visible,
            _wishlist_changed,
            ignored=frozenset({"added_by_user_id"}),
            normalize=_wishlist_normalize,
            trip_id_of=_trip_id_of_wishlist,
            create=_create_wishlist,
            update=_update_wishlist,
            delete=_delete_wishlist,
            restore=_restore_wishlist,
        ),
        SyncTable(
            "journal_entries",
            JournalEntry,
            JournalEntryRow.model_validate,
            _journal_visible,
            _journal_changed,
            ignored=frozenset({"author_user_id"}),
            same=_journal_same,
            trip_id_of=_trip_id_of_journal,
            create=_create_journal,
            update=_update_journal,
            delete=_delete_journal,
        ),
        SyncTable(
            "private_notes",
            PrivateNote,
            PrivateNoteRow.model_validate,
            _note_visible,
            _note_changed,
            ignored=frozenset({"author_user_id"}),
            same=_note_same,
            trip_id_of=_trip_id_of_note,
            create=_create_note,
            update=_update_note,
            delete=_delete_note,
            delete_role="viewer",
            update_role="viewer",
        ),
        SyncTable(
            "day_absences",
            DayAbsence,
            DayAbsenceRow.model_validate,
            _absence_visible,
            _absence_changed,
            trip_id_of=_trip_id_of_absence,
            create=_create_absence,
            update=_update_absence,
            delete=_delete_absence,
        ),
        # Derived by the server when stops change; clients only read them.
        SyncTable(
            "route_legs",
            RouteLeg,
            RouteLegRow.model_validate,
            lambda uid: RouteLeg.trip_id.in_(_member_trips(uid)),
            lambda uid, lo, full: and_(
                RouteLeg.trip_id.in_(_member_trips(uid)),
                _fresh(RouteLeg, lo, RouteLeg.trip_id.in_(full)),
                # A leftover live leg of a transfer pair is never sent (tombstones are).
                or_(RouteLeg.deleted_at.is_not(None), live_leg_clause()),
            ),
        ),
        # Written by the server's status poll; clients only read them (a push is `read_only`).
        SyncTable(
            "transport_status",
            TransportStatus,
            TransportStatusRow.model_validate,
            lambda uid: TransportStatus.trip_id.in_(_member_trips(uid)),
            lambda uid, lo, full: and_(
                TransportStatus.trip_id.in_(_member_trips(uid)),
                _fresh(TransportStatus, lo, TransportStatus.trip_id.in_(full)),
            ),
        ),
    )
}
