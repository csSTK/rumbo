"""Lodgings: where the group sleeps on one or more consecutive days of a trip.

A day points at its lodging through `days.lodging_id`, so a lodging's days are the live days
that carry its id. A lodging left without live days (last day deleted, moved away or removed
from the set) is soft-deleted in the same transaction. Every write runs under the trip lock and
bumps versions through the ORM, so changes sync.
"""

import uuid
from collections.abc import Iterable
from datetime import UTC, datetime

from fastapi import HTTPException, status
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import flag_modified

from rumbo.bookings.models import Booking
from rumbo.trips import places as place_rules
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import LodgingCreate, LodgingOut, LodgingUpdate, PlaceBrief
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Day, Lodging, Place
from rumbo.trips.ordering import invalid

LODGING_BOOKING_TYPES = ("accommodation", "campsite")


async def _live_lodgings(db: AsyncSession, trip_id: uuid.UUID) -> list[Lodging]:
    rows = await db.scalars(
        select(Lodging)
        .where(Lodging.trip_id == trip_id, Lodging.deleted_at.is_(None))
        .order_by(Lodging.created_at, Lodging.id)
    )
    return list(rows)


async def _get_lodging(db: AsyncSession, trip_id: uuid.UUID, lodging_id: uuid.UUID) -> Lodging:
    row = await db.get(Lodging, lodging_id)
    if row is None or row.trip_id != trip_id or row.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Lodging not found")
    return row


async def require_live_lodging(db: AsyncSession, trip_id: uuid.UUID, lodging_id: uuid.UUID) -> None:
    row = await db.get(Lodging, lodging_id)
    if row is None or row.trip_id != trip_id or row.deleted_at is not None:
        raise invalid("lodging_id must be a lodging of this trip")


async def resolve_day_lodging(
    db: AsyncSession, trip_id: uuid.UUID, lodging_id: uuid.UUID
) -> uuid.UUID | None:
    """For a day written through sync: the lodging id to store. A live lodging of the trip is
    kept, a since-deleted one of the trip becomes None (the client raced a delete), any other
    (unknown or of another trip) is a 422."""
    row = await db.get(Lodging, lodging_id)
    if row is None or row.trip_id != trip_id:
        raise invalid("lodging_id must be a lodging of this trip")
    return None if row.deleted_at is not None else lodging_id


async def non_consecutive_lodgings(db: AsyncSession, trip_id: uuid.UUID) -> set[uuid.UUID]:
    """Live lodgings whose live days are not a gap-free run of positions (pending changes are
    flushed first). The lodging API rejects such sets; the day PATCH uses this to do the same."""
    await db.flush()
    rows = await db.execute(
        select(Day.lodging_id, Day.position)
        .where(Day.trip_id == trip_id, Day.deleted_at.is_(None), Day.lodging_id.is_not(None))
        .order_by(Day.position)
    )
    positions: dict[uuid.UUID, list[int]] = {}
    for lodging_id, position in rows:
        if lodging_id is None:
            continue
        positions.setdefault(lodging_id, []).append(position)
    return {
        lid
        for lid, ps in positions.items()
        if any(b != a + 1 for a, b in zip(ps, ps[1:], strict=False))
    }


async def require_still_consecutive(
    db: AsyncSession, trip_id: uuid.UUID, broken_before: set[uuid.UUID]
) -> None:
    """422 if a change split a lodging's days (lodgings already split before are left alone)."""
    if await non_consecutive_lodgings(db, trip_id) - broken_before:
        raise invalid("A lodging's days must be consecutive")


async def split_lodging_at_gap(
    db: AsyncSession, trip_id: uuid.UUID, lodging_id: uuid.UUID
) -> list[uuid.UUID]:
    """Split a lodging whose live days are no longer consecutive into one lodging per run of
    consecutive days (a day inserted or moved into the middle of a multi-night lodging).

    The first run keeps the row, with its booking link; each later run gets a fresh lodging with
    the same place and notes and no booking link. Day links change through the ORM, so versions
    bump and the change syncs. Returns the new lodging ids in day order (empty when the lodging
    is consecutive or not live). The caller owns the transaction and the trip lock."""
    await db.flush()
    lodging = await db.get(Lodging, lodging_id)
    if lodging is None or lodging.trip_id != trip_id or lodging.deleted_at is not None:
        return []
    days = list(
        await db.scalars(
            select(Day)
            .where(Day.trip_id == trip_id, Day.deleted_at.is_(None), Day.lodging_id == lodging_id)
            .order_by(Day.position)
        )
    )
    runs: list[list[Day]] = []
    for day in days:
        if runs and day.position == runs[-1][-1].position + 1:
            runs[-1].append(day)
        else:
            runs.append([day])
    new_ids: list[uuid.UUID] = []
    for run in runs[1:]:
        fresh = Lodging(trip_id=trip_id, place_id=lodging.place_id, notes=lodging.notes)
        db.add(fresh)
        await db.flush()
        for day in run:
            day.lodging_id = fresh.id
        new_ids.append(fresh.id)
    await db.flush()
    return new_ids


async def drop_if_empty(
    db: AsyncSession, lodging_ids: Iterable[uuid.UUID | None], now: datetime
) -> None:
    """Soft-delete each lodging that has no live day left. The caller flushed its day changes."""
    for lodging_id in {i for i in lodging_ids if i is not None}:
        left = await db.scalar(
            select(func.count())
            .select_from(Day)
            .where(Day.lodging_id == lodging_id, Day.deleted_at.is_(None))
        )
        lodging = await db.get(Lodging, lodging_id)
        if not left and lodging is not None and lodging.deleted_at is None:
            lodging.deleted_at = now
    await db.flush()


async def unlink_booking(db: AsyncSession, trip_id: uuid.UUID, booking_id: uuid.UUID) -> None:
    """Clear `booking_id` on the trip's lodgings that point at a booking that was soft-deleted or
    changed to a type no lodging may link to. Bumps their versions so the change syncs."""
    rows = await db.scalars(
        select(Lodging).where(Lodging.trip_id == trip_id, Lodging.booking_id == booking_id)
    )
    for lodging in rows:
        lodging.booking_id = None
    await db.flush()


async def _outs(db: AsyncSession, lodgings: list[Lodging]) -> list[LodgingOut]:
    if not lodgings:
        return []
    ids = [lodging.id for lodging in lodgings]
    days = await db.execute(
        select(Day.lodging_id, Day.id)
        .where(Day.lodging_id.in_(ids), Day.deleted_at.is_(None))
        .order_by(Day.position)
    )
    by_lodging: dict[uuid.UUID, list[uuid.UUID]] = {i: [] for i in ids}
    for lodging_id, day_id in days:
        if lodging_id is not None:
            by_lodging[lodging_id].append(day_id)
    places = {
        p.id: p
        for p in await db.scalars(select(Place).where(Place.id.in_({x.place_id for x in lodgings})))
    }
    outs = []
    for lodging in lodgings:
        p = places[lodging.place_id]
        longitude, latitude = p.location
        outs.append(
            LodgingOut(
                id=lodging.id,
                trip_id=lodging.trip_id,
                place_id=lodging.place_id,
                place=PlaceBrief(
                    id=p.id,
                    name=p.name,
                    longitude=longitude,
                    latitude=latitude,
                    country_code=p.country_code,
                ),
                booking_id=lodging.booking_id,
                notes=lodging.notes,
                day_ids=by_lodging[lodging.id],
                version=lodging.version,
                created_at=lodging.created_at,
                updated_at=lodging.updated_at,
            )
        )
    return outs


async def list_lodgings(db: AsyncSession, trip_id: uuid.UUID) -> list[LodgingOut]:
    return await _outs(db, await _live_lodgings(db, trip_id))


async def _require_place(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> None:
    if not await place_rules.usable_in_trip(db, trip_id, place_id):
        raise invalid("place_id does not exist")


async def _require_booking(db: AsyncSession, trip_id: uuid.UUID, booking_id: uuid.UUID) -> None:
    booking = await db.get(Booking, booking_id)
    if (
        booking is None
        or booking.trip_id != trip_id
        or booking.deleted_at is not None
        or booking.type not in LODGING_BOOKING_TYPES
    ):
        raise invalid("booking_id must be an accommodation or campsite booking of this trip")


async def _resolve_days(
    db: AsyncSession, trip_id: uuid.UUID, day_ids: list[uuid.UUID]
) -> list[Day]:
    """The days in position order; 422 unless unique, live, of this trip and consecutive."""
    if len(set(day_ids)) != len(day_ids):
        raise invalid("day_ids must not repeat")
    days = list(
        await db.scalars(
            select(Day)
            .where(Day.id.in_(day_ids), Day.trip_id == trip_id, Day.deleted_at.is_(None))
            .order_by(Day.position)
        )
    )
    if len(days) != len(day_ids):
        raise invalid("day_ids must be days of this trip")
    if any(b.position != a.position + 1 for a, b in zip(days, days[1:], strict=False)):
        raise invalid("day_ids must be consecutive days")
    return days


def _taken_from(days: list[Day], lodging_id: uuid.UUID | None, replace: bool) -> set[uuid.UUID]:
    """Lodgings that hold some of `days`: 409 unless `replace` moves the days away from them."""
    taken = {d.lodging_id for d in days if d.lodging_id not in (None, lodging_id)}
    if taken and not replace:
        raise HTTPException(status.HTTP_409_CONFLICT, "A day already has another lodging")
    return {t for t in taken if t is not None}


async def _assign(
    db: AsyncSession,
    lodging: Lodging,
    days: list[Day],
    taken: set[uuid.UUID],
    *,
    is_new: bool = False,
) -> None:
    """Point `days` at `lodging`, clear its other days and the days' previous lodgings (`taken`).
    Every lodging whose day set changes gets a version bump; those left empty are soft-deleted."""
    wanted = {d.id for d in days}
    now = datetime.now(UTC)
    pending_update = not is_new and db.is_modified(lodging)  # autoflush below would write it
    previous = await db.scalars(
        select(Day).where(
            Day.lodging_id == lodging.id, Day.deleted_at.is_(None), Day.id.not_in(wanted)
        )
    )
    changed = False
    for day in previous:
        day.lodging_id = None
        changed = True
    for day in days:
        if day.lodging_id != lodging.id:
            day.lodging_id = lodging.id
            changed = True
    if changed and not is_new and not pending_update and not db.is_modified(lodging):
        flag_modified(lodging, "version")  # day set changed: bump the lodging's version too
    for other_id in taken:
        other = await db.get(Lodging, other_id)
        if other is not None and not db.is_modified(other):
            flag_modified(other, "version")
    await db.flush()
    await drop_if_empty(db, taken, now)


async def _flush_new(db: AsyncSession, lodging: Lodging, *, commit: bool) -> None:
    """Flush a new lodging, 409 on an id clash. Without `commit` a savepoint keeps the caller's
    transaction usable; with it the whole session is rolled back."""
    try:
        if commit:
            await db.flush()
        else:
            async with db.begin_nested():
                await db.flush()
    except IntegrityError:
        if commit:
            await db.rollback()
        raise HTTPException(
            status.HTTP_409_CONFLICT, "A lodging with this id already exists"
        ) from None


async def create_lodging(
    db: AsyncSession, access: TripAccess, body: LodgingCreate, *, commit: bool = True
) -> LodgingOut:
    """`commit=False` writes inside the caller's transaction (flushed, not committed), like the
    itinerary services; the caller commits or rolls back."""
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    await _require_place(db, trip_id, body.place_id)
    if body.booking_id is not None:
        await _require_booking(db, trip_id, body.booking_id)
    days = await _resolve_days(db, trip_id, body.day_ids)
    if body.id is not None and await db.get(Lodging, body.id) is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "A lodging with this id already exists")
    taken = _taken_from(days, None, body.replace)
    values = body.model_dump(exclude_none=True, exclude={"day_ids", "replace"})
    lodging = Lodging(trip_id=trip_id, **values)
    db.add(lodging)
    await _flush_new(db, lodging, commit=commit)
    await _assign(db, lodging, days, taken, is_new=True)
    if commit:
        await db.commit()
    await db.refresh(lodging)
    return (await _outs(db, [lodging]))[0]


async def update_lodging(
    db: AsyncSession,
    access: TripAccess,
    lodging_id: uuid.UUID,
    body: LodgingUpdate,
    *,
    commit: bool = True,
) -> LodgingOut:
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    lodging = await _get_lodging(db, trip_id, lodging_id)
    changes = body.model_dump(exclude_unset=True, exclude={"day_ids", "replace"})
    if changes.get("place_id") not in (None, lodging.place_id):
        await _require_place(db, trip_id, changes["place_id"])
    if changes.get("booking_id") not in (None, lodging.booking_id):
        await _require_booking(db, trip_id, changes["booking_id"])
    days = None
    taken: set[uuid.UUID] = set()
    if body.day_ids is not None:
        days = await _resolve_days(db, trip_id, body.day_ids)
        taken = _taken_from(days, lodging.id, body.replace)
    for field, value in changes.items():
        setattr(lodging, field, value)
    if days is not None:
        await _assign(db, lodging, days, taken)
    await db.flush()
    if commit:
        await db.commit()
    await db.refresh(lodging)
    return (await _outs(db, [lodging]))[0]


async def delete_lodging(
    db: AsyncSession, access: TripAccess, lodging_id: uuid.UUID, *, commit: bool = True
) -> None:
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    lodging = await _get_lodging(db, trip_id, lodging_id)
    days = await db.scalars(
        select(Day).where(Day.lodging_id == lodging.id, Day.deleted_at.is_(None))
    )
    for day in days:
        day.lodging_id = None
    lodging.deleted_at = datetime.now(UTC)
    if commit:
        await db.commit()
    else:
        await db.flush()


async def create_lodging_row(
    db: AsyncSession,
    access: TripAccess,
    *,
    id: uuid.UUID,
    place_id: uuid.UUID,
    notes: str | None,
    booking_id: uuid.UUID | None,
) -> None:
    """Sync create: the lodging row only, same validation as `create_lodging`. The client sends
    the lodging's days as day rows with `lodging_id`, so no day set is needed here."""
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    await _require_place(db, trip_id, place_id)
    if booking_id is not None:
        await _require_booking(db, trip_id, booking_id)
    if await db.get(Lodging, id) is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "A lodging with this id already exists")
    db.add(Lodging(id=id, trip_id=trip_id, place_id=place_id, notes=notes, booking_id=booking_id))
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(
            status.HTTP_409_CONFLICT, "A lodging with this id already exists"
        ) from None
    await db.commit()
