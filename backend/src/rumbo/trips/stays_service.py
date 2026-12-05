"""Stays: a run of nights at one place. A stay owns its days (`days.stay_id`) as a contiguous
block of the trip's days; stay positions are contiguous (0..n-1) among live stays.

Changing a stay's nights adds days after its last day or soft-deletes its last days (with
their stops); moving a stay moves its block of days. Day positions stay contiguous. When the
trip has a start date, its end date follows the live day count. Positions use the same
parking trick as the itinerary service (partial unique indexes).
"""

import uuid
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException, status
from sqlalchemy import select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from rumbo.integrations.routing import Router
from rumbo.journal import entries as journal_entries
from rumbo.journal import media as journal_media
from rumbo.notes import service as private_notes
from rumbo.trips import absences, legs, lodgings_service, places
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import StayCreate, StayOut, StayUpdate
from rumbo.trips.itinerary_service import (
    _finish,
    _live_days,
    _live_stops,
    _resequence,
    unlink_bookings_from_stops,
)
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Day, Stay
from rumbo.trips.ordering import PARK, conflict, insert_at, invalid


async def _live_stays(db: AsyncSession, trip_id: uuid.UUID) -> list[Stay]:
    with db.no_autoflush:
        rows = await db.scalars(
            select(Stay)
            .where(Stay.trip_id == trip_id, Stay.deleted_at.is_(None))
            .order_by(Stay.position)
        )
        return list(rows)


async def _get_stay(db: AsyncSession, trip_id: uuid.UUID, stay_id: uuid.UUID) -> Stay:
    stay = await db.get(Stay, stay_id)
    if stay is None or stay.trip_id != trip_id or stay.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Stay not found")
    return stay


async def _require_place(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> None:
    if not await places.usable_in_trip(db, trip_id, place_id):
        raise invalid("place_id does not exist")


async def _resequence_stays(db: AsyncSession, order: list[Stay], new: Stay | None = None) -> None:
    """Number `order` 0..n-1; `new` (a stay not stored yet) keeps its slot but is not written."""
    changed = [(s, i) for i, s in enumerate(order) if s is not new and s.position != i]
    if not changed:
        return
    with db.no_autoflush:
        await db.execute(
            update(Stay)
            .where(Stay.id.in_([s.id for s, _ in changed]))
            .values(position=Stay.position + PARK)
            .execution_options(synchronize_session=False)
        )
    for stay, pos in changed:
        set_committed_value(stay, "position", stay.position + PARK)
        stay.position = pos
    await db.flush()


def _block_index(following: list[Stay], days: list[Day]) -> int:
    """Where a stay's days go among `days` (which exclude them): before the first day of the
    next stay that has days, else at the end."""
    for stay in following:
        for i, day in enumerate(days):
            if day.stay_id == stay.id:
                return i
    return len(days)


async def _splice_days(
    db: AsyncSession, trip_id: uuid.UUID, rest: list[Day], index: int, block: list[Day]
) -> None:
    """Make `block` (existing or new days) follow `rest[:index]`, then number every day."""
    order = rest[:index] + block + rest[index:]
    new = [d for d in block if d.position is None]
    await _resequence(db, Day, [(d, trip_id, i) for i, d in enumerate(order) if d not in new])
    for day in new:
        day.position = order.index(day)
        db.add(day)
    await db.flush()


async def _sync_end_date(db: AsyncSession, access: TripAccess) -> None:
    trip = access.trip
    if trip.start_date is None:
        return
    count = len(await _live_days(db, trip.id))
    end = trip.start_date + timedelta(days=max(count, 1) - 1)
    if trip.end_date != end:
        trip.end_date = end
        await db.flush()


def _out(stay: Stay) -> StayOut:
    return StayOut.model_validate(stay)


async def list_stays(db: AsyncSession, trip_id: uuid.UUID) -> list[StayOut]:
    return [_out(s) for s in await _live_stays(db, trip_id)]


async def _fill_run(
    db: AsyncSession, access: TripAccess, live: list[Day], nights: int
) -> list[Day]:
    """The days a new stay takes over: the first `nights` days of the earliest run of
    consecutive days that have no stay and are no travel days (a transport booking covers
    them). Only dated trips fill; undated trips append."""
    trip = access.trip
    if trip.start_date is None or all(d.stay_id is not None for d in live):
        return []
    from rumbo.planner.service import day_transport  # planner imports trips: no top-level cycle

    travel = set(await day_transport(db, trip))
    run: list[Day] = []
    for day in live:
        if day.stay_id is None and day.position not in travel:
            run.append(day)
        elif run:
            break
    return run[:nights]


def _fill_position(stays: list[Stay], live: list[Day], first: int) -> int:
    """Stay position for a stay whose days start at index `first` of `live`: after the last
    stay that has a day before it."""
    before = {d.stay_id for d in live[:first] if d.stay_id is not None}
    last = [i for i, s in enumerate(stays) if s.id in before]
    return last[-1] + 1 if last else 0


async def create_stay(
    db: AsyncSession,
    access: TripAccess,
    routing: Router | None,
    body: StayCreate,
    *,
    days: bool = True,
    fill_stayless: bool = False,
    commit: bool = True,
) -> StayOut:
    """`days=False` stores the stay row only (sync: the client sends its days as own rows).
    `fill_stayless=True` (REST, assistant) lets the stay take the earliest run of stay-less
    days of a dated trip before any day is appended; the default always appends."""
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    before = await legs.snapshot(db, trip_id)
    await _require_place(db, trip_id, body.place_id)
    if body.id is not None and await db.get(Stay, body.id) is not None:
        raise conflict("A stay with this id already exists")
    stays = await _live_stays(db, trip_id)
    values = body.model_dump(exclude_none=True, exclude={"position"})
    stay = Stay(trip_id=trip_id, position=0, **values)
    live = await _live_days(db, trip_id) if days else []
    fill = await _fill_run(db, access, live, body.nights) if days and fill_stayless else []
    position = body.position
    if fill:
        position = _fill_position(stays, live, live.index(fill[0]))
    order = list(stays)
    insert_at(order, stay, position)
    await _resequence_stays(db, order, new=stay)
    stay.position = order.index(stay)
    db.add(stay)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise conflict("A stay with this id already exists") from None
    if days:
        extra = body.nights - len(fill)
        for day in fill:
            day.stay_id = stay.id
        if extra > 0:
            block = [Day(trip_id=trip_id, stay_id=stay.id) for _ in range(extra)]
            if fill:
                index = live.index(fill[-1]) + 1
            else:
                index = _block_index(order[order.index(stay) + 1 :], live)
            await _splice_days(db, trip_id, live, index, block)
        else:
            await db.flush()
        await _sync_end_date(db, access)
    await _finish(db, access, routing, before, commit=commit)
    await db.refresh(stay)
    return _out(stay)


async def _set_nights(db: AsyncSession, trip_id: uuid.UUID, stay: Stay, nights: int) -> None:
    days = await _live_days(db, trip_id)
    own = [d for d in days if d.stay_id == stay.id]
    diff = nights - len(own)
    if diff > 0:
        rest = days
        if own:
            index = days.index(own[-1]) + 1
        else:
            following = [s for s in await _live_stays(db, trip_id) if s.position > stay.position]
            index = _block_index(following, days)
        block = [Day(trip_id=trip_id, stay_id=stay.id) for _ in range(diff)]
        await _splice_days(db, trip_id, rest, index, block)
    elif diff < 0:
        now = datetime.now(UTC)
        gone = own[diff:]
        gone_stops: list[uuid.UUID] = []
        for day in gone:
            for stop in await _live_stops(db, day.id):
                stop.deleted_at = now
                gone_stops.append(stop.id)
            day.deleted_at = now
            day.overnight_stop_id = None
        await private_notes.tombstone_for_targets(db, [d.id for d in gone], gone_stops)
        await journal_entries.tombstone_for_days(db, [d.id for d in gone])
        await journal_media.purge_for_days(db, [d.id for d in gone])
        await unlink_bookings_from_stops(db, gone_stops)
        await absences.clear_days(db, [d.id for d in gone])
        await db.flush()
        await lodgings_service.drop_if_empty(db, [d.lodging_id for d in gone], now)
        rest = [d for d in days if d not in gone]
        await _resequence(db, Day, [(d, trip_id, i) for i, d in enumerate(rest)])


async def _move(db: AsyncSession, trip_id: uuid.UUID, stay: Stay, position: int) -> None:
    others = [s for s in await _live_stays(db, trip_id) if s.id != stay.id]
    order = list(others)
    insert_at(order, stay, position)
    days = await _live_days(db, trip_id)
    block = [d for d in days if d.stay_id == stay.id]
    rest = [d for d in days if d.stay_id != stay.id]
    index = _block_index(order[order.index(stay) + 1 :], rest)
    await _resequence_stays(db, order)
    await _splice_days(db, trip_id, rest, index, block)


async def update_stay(
    db: AsyncSession,
    access: TripAccess,
    routing: Router | None,
    stay_id: uuid.UUID,
    body: StayUpdate,
    *,
    days: bool = True,
    commit: bool = True,
) -> StayOut:
    """`days=False` changes the stay row (and stay order) only: no days added, removed or
    shifted, no end date change (sync: the client sends day changes as own rows)."""
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    before = await legs.snapshot(db, trip_id)
    stay = await _get_stay(db, trip_id, stay_id)
    changes = body.model_dump(exclude_unset=True)
    position = changes.pop("position", None)
    nights = changes.get("nights")
    if "place_id" in changes and changes["place_id"] != stay.place_id:
        await _require_place(db, trip_id, changes["place_id"])
    for field, value in changes.items():
        setattr(stay, field, value)
    await db.flush()
    if days:
        if nights is not None:
            await _set_nights(db, trip_id, stay, nights)
        if position is not None:
            await _move(db, trip_id, stay, position)
        await _sync_end_date(db, access)
    elif position is not None:
        order = [s for s in await _live_stays(db, trip_id) if s.id != stay.id]
        insert_at(order, stay, position)
        await _resequence_stays(db, order)
    await _finish(db, access, routing, before, commit=commit)
    await db.refresh(stay)
    return _out(stay)


async def delete_stay(
    db: AsyncSession,
    access: TripAccess,
    routing: Router | None,
    stay_id: uuid.UUID,
    *,
    delete_days: bool = False,
    commit: bool = True,
) -> None:
    """Soft delete. `delete_days`: its days and their stops go too; else the days stay,
    detached from any stay."""
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    before = await legs.snapshot(db, trip_id)
    stay = await _get_stay(db, trip_id, stay_id)
    now = datetime.now(UTC)
    days = await _live_days(db, trip_id)
    own = [d for d in days if d.stay_id == stay.id]
    gone_stops: list[uuid.UUID] = []
    for day in own:
        if delete_days:
            for stop in await _live_stops(db, day.id):
                stop.deleted_at = now
                gone_stops.append(stop.id)
            day.deleted_at = now
            day.overnight_stop_id = None
        else:
            day.stay_id = None
    if delete_days:
        await private_notes.tombstone_for_targets(db, [d.id for d in own], gone_stops)
        await journal_entries.tombstone_for_days(db, [d.id for d in own])
        await journal_media.purge_for_days(db, [d.id for d in own])
        await unlink_bookings_from_stops(db, gone_stops)
    stay.deleted_at = now
    if delete_days:
        await absences.clear_days(db, [d.id for d in own])
    await db.flush()
    if delete_days:
        await lodgings_service.drop_if_empty(db, [d.lodging_id for d in own], now)
    if delete_days:
        rest = [d for d in days if d not in own]
        await _resequence(db, Day, [(d, trip_id, i) for i, d in enumerate(rest)])
    remaining = [s for s in await _live_stays(db, trip_id) if s.id != stay.id]
    await _resequence_stays(db, remaining)
    if delete_days:
        await _sync_end_date(db, access)
    await _finish(db, access, routing, before, commit=commit)
