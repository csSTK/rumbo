"""Stays: a run of nights at one place. A stay owns its days (`days.stay_id`) as a contiguous
block of the trip's days; stay positions are contiguous (0..n-1) among live stays.

Changing a stay's nights adds days after its last day or soft-deletes its last days (with
their stops); moving a stay moves its block of days. Day positions stay contiguous. When the
trip has a start date, its end date follows the live day count. Positions use the same
parking trick as the itinerary service (partial unique indexes).
"""

import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.transport_days import day_transport
from rumbo.integrations.routing import Router
from rumbo.journal import entries as journal_entries
from rumbo.journal import media as journal_media
from rumbo.notes import service as private_notes
from rumbo.trips import absences, legs, lodgings_service, places
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import StayCreate, StayOut, StayUpdate
from rumbo.trips.itinerary_service import (
    finish,
    live_days,
    live_stops,
    resequence,
    unlink_bookings_from_stops,
)
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Day, Stay
from rumbo.trips.ordering import conflict, insert_at, invalid
from rumbo.trips.stay_order import live_stays, resequence_stays


async def _get_stay(db: AsyncSession, trip_id: uuid.UUID, stay_id: uuid.UUID) -> Stay:
    stay = await db.get(Stay, stay_id)
    if stay is None or stay.trip_id != trip_id or stay.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Stay not found")
    return stay


async def _require_place(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> None:
    if not await places.usable_in_trip(db, trip_id, place_id):
        raise invalid("place_id does not exist")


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
    await resequence(db, Day, [(d, trip_id, i) for i, d in enumerate(order) if d not in new])
    for day in new:
        day.position = order.index(day)
        db.add(day)
    await db.flush()


async def _sync_end_date(db: AsyncSession, access: TripAccess) -> None:
    trip = access.trip
    if trip.start_date is None:
        return
    count = len(await live_days(db, trip.id))
    end = trip.start_date + timedelta(days=max(count, 1) - 1)
    if trip.end_date != end:
        trip.end_date = end
        await db.flush()


def _out(stay: Stay) -> StayOut:
    return StayOut.model_validate(stay)


async def list_stays(db: AsyncSession, trip_id: uuid.UUID) -> list[StayOut]:
    return [_out(s) for s in await live_stays(db, trip_id)]


@dataclass
class FillPlan:
    """Where a new stay's days go. `fill`: existing stay-less days it takes over; `extra`:
    days to append; `order`: the live stays with the new one at its final position; `index`:
    where the appended days go among the live days (after the filled run, else before the
    first day of the next stay that has days)."""

    fill: list[Day]
    extra: int
    order: list[Stay]
    index: int


async def fill_travel_days(db: AsyncSession, access: TripAccess) -> set[int] | None:
    """Positions of the days a stay must not take (a transport booking covers them); None
    on an undated trip, which never fills."""
    trip = access.trip
    if trip.start_date is None:
        return None
    return set(await day_transport(db, trip))


async def create_fill_travel_days(db: AsyncSession, access: TripAccess) -> set[int]:
    """Like `fill_travel_days` for a new stay: an undated trip fills its stay-less days too
    (no day has transport there, so none is skipped)."""
    return await fill_travel_days(db, access) or set()


def plan_fill(
    stays: list[Stay],
    live: list[Day],
    travel: set[int] | None,
    new: Stay,
    nights: int,
    position: int | None,
) -> FillPlan:
    """Pure planner shared by `create_stay` and the assistant's dry run. The new stay takes
    the first `nights` days of the earliest run of consecutive days that have no stay and
    are no travel days (`travel=None`: nothing is filled, all days are appended); its stay
    position then follows its days, else `position` (None = last)."""
    fill: list[Day] = []
    if travel is not None:
        for day in live:
            if day.stay_id is None and day.position not in travel:
                fill.append(day)
            elif fill:
                break
        fill = fill[:nights]
    if fill:
        before = {d.stay_id for d in live[: live.index(fill[0])] if d.stay_id is not None}
        last = [i for i, s in enumerate(stays) if s.id in before]
        position = last[-1] + 1 if last else 0
    order = list(stays)
    insert_at(order, new, position)
    if fill:
        index = live.index(fill[-1]) + 1
    else:
        index = _block_index(order[order.index(new) + 1 :], live)
    return FillPlan(fill, max(nights - len(fill), 0), order, index)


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
    days before any day is appended (dated or not); the default always appends."""
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    before = await legs.snapshot(db, trip_id)
    await _require_place(db, trip_id, body.place_id)
    if body.id is not None and await db.get(Stay, body.id) is not None:
        raise conflict("A stay with this id already exists")
    stays = await live_stays(db, trip_id)
    values = body.model_dump(exclude_none=True, exclude={"position"})
    stay = Stay(trip_id=trip_id, position=0, **values)
    live = await live_days(db, trip_id) if days else []
    travel = await create_fill_travel_days(db, access) if days and fill_stayless else None
    plan = plan_fill(stays, live, travel, stay, body.nights, body.position)
    order = plan.order
    await resequence_stays(db, order, new=stay)
    stay.position = order.index(stay)
    db.add(stay)
    try:
        await db.flush()
    except IntegrityError:
        await db.rollback()
        raise conflict("A stay with this id already exists") from None
    if days:
        for day in plan.fill:
            day.stay_id = stay.id
        if plan.extra > 0:
            block = [Day(trip_id=trip_id, stay_id=stay.id) for _ in range(plan.extra)]
            await _splice_days(db, trip_id, live, plan.index, block)
        else:
            await db.flush()
        await _sync_end_date(db, access)
    await finish(db, access, routing, before, commit=commit)
    await db.refresh(stay)
    return _out(stay)


def take_over(order: list[Any], at: int, count: int, blocked: Callable[[Any], bool]) -> list[Any]:
    """The days of `order` from `at` on that more nights take over before any day is added:
    the consecutive ones without a stay that `blocked` (a travel day) does not exclude, at
    most `count`. One rule for `_set_nights` and the assistant's dry run."""
    taken: list[Any] = []
    for day in order[at:]:
        if day.stay_id is not None or blocked(day) or len(taken) == count:
            break
        taken.append(day)
    return taken


async def _set_nights(
    db: AsyncSession, trip_id: uuid.UUID, stay: Stay, nights: int, travel: set[int] | None = None
) -> None:
    """`travel` (positions of days a transport booking covers; None on an undated trip) turns on
    the take-over: more nights first take the days without a stay (no travel days) that directly
    follow the stay's block, then add new days."""
    days = await live_days(db, trip_id)
    own = [d for d in days if d.stay_id == stay.id]
    diff = nights - len(own)
    if diff > 0:
        rest = days
        if own:
            index = days.index(own[-1]) + 1
        else:
            following = [s for s in await live_stays(db, trip_id) if s.position > stay.position]
            index = _block_index(following, days)
        taken: list[Day] = []
        if travel is not None:
            taken = take_over(days, index, diff, lambda d: d.position in travel)
        for day in taken:
            day.stay_id = stay.id
        if len(taken) < diff:
            block = [Day(trip_id=trip_id, stay_id=stay.id) for _ in range(diff - len(taken))]
            await _splice_days(db, trip_id, rest, index + len(taken), block)
        else:
            await db.flush()
    elif diff < 0:
        now = datetime.now(UTC)
        gone = own[diff:]
        gone_stops: list[uuid.UUID] = []
        for day in gone:
            for stop in await live_stops(db, day.id):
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
        await resequence(db, Day, [(d, trip_id, i) for i, d in enumerate(rest)])


async def _move(db: AsyncSession, trip_id: uuid.UUID, stay: Stay, position: int) -> None:
    others = [s for s in await live_stays(db, trip_id) if s.id != stay.id]
    order = list(others)
    insert_at(order, stay, position)
    days = await live_days(db, trip_id)
    block = [d for d in days if d.stay_id == stay.id]
    rest = [d for d in days if d.stay_id != stay.id]
    index = _block_index(order[order.index(stay) + 1 :], rest)
    await resequence_stays(db, order)
    await _splice_days(db, trip_id, rest, index, block)


async def update_stay(
    db: AsyncSession,
    access: TripAccess,
    routing: Router | None,
    stay_id: uuid.UUID,
    body: StayUpdate,
    *,
    days: bool = True,
    move_days: bool = False,
    commit: bool = True,
) -> StayOut:
    """`days=False` changes the stay row (and stay order) only: no days added, removed or
    shifted, no end date change (sync: the client sends day changes as own rows). `move_days`
    (with `days=False`: the user moved this stay, not a renumbering of a neighbour) puts its
    day block where its position says, in one step, so a multi-night lodging is never split."""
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
            await _set_nights(db, trip_id, stay, nights, await fill_travel_days(db, access))
        if position is not None:
            await _move(db, trip_id, stay, position)
        await _sync_end_date(db, access)
    elif move_days:
        await _move(db, trip_id, stay, stay.position if position is None else position)
    elif position is not None:
        order = [s for s in await live_stays(db, trip_id) if s.id != stay.id]
        insert_at(order, stay, position)
        await resequence_stays(db, order)
    await finish(db, access, routing, before, commit=commit)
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
    days = await live_days(db, trip_id)
    own = [d for d in days if d.stay_id == stay.id]
    gone_stops: list[uuid.UUID] = []
    for day in own:
        if delete_days:
            for stop in await live_stops(db, day.id):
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
        await resequence(db, Day, [(d, trip_id, i) for i, d in enumerate(rest)])
    remaining = [s for s in await live_stays(db, trip_id) if s.id != stay.id]
    await resequence_stays(db, remaining)
    if delete_days:
        await _sync_end_date(db, access)
    await finish(db, access, routing, before, commit=commit)
