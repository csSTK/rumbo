"""Days and stops of a trip.

Positions are contiguous (0..n-1) among non-deleted rows. The partial unique indexes forbid
transient duplicates, so rows that change position are first parked at `position + PARK` with
one bulk UPDATE (no version bump), then written to their final position via the ORM (one
version bump per row).
"""

import uuid
from collections.abc import Collection
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from rumbo.bookings.models import Booking
from rumbo.integrations.routing import Router
from rumbo.journal import entries as journal_entries
from rumbo.journal import media as journal_media
from rumbo.journal.models import JournalEntry, JournalPhoto, TripTrack
from rumbo.notes import service as private_notes
from rumbo.notes.models import PrivateNote
from rumbo.trips import absences, legs, lodgings_service
from rumbo.trips import places as place_rules
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import (
    DayCreate,
    DayOut,
    DayUpdate,
    PlaceBrief,
    StopCreate,
    StopOut,
    StopUpdate,
)
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Day, DayAbsence, Place, Stay, Stop
from rumbo.trips.ordering import PARK, conflict, insert_at, invalid
from rumbo.trips.stay_order import live_stays, resequence_stays


async def finish(
    db: AsyncSession,
    access: TripAccess,
    routing: Router | None,
    before: set[legs.PairKey],
    dirty: frozenset[uuid.UUID] = frozenset(),
    commit: bool = True,
) -> None:
    """Commit the write together with its stale-leg cleanup, then route new legs unlocked.

    `commit=False` is the transaction-owned mode: the write and the cleanup are only flushed,
    nothing is routed, and the caller commits (or rolls back) and routes the new legs itself.
    """
    pairs = await legs.prepare(db, access.trip.id, before, dirty)
    if not commit:
        await db.flush()
        return
    await db.commit()
    if routing is None:
        raise ValueError("routing is required unless commit=False")
    await legs.compute(db, access.trip, routing, pairs)


# Reads and the parking UPDATE run without autoflush so edits already made to a row are
# flushed once, together with its final position (one version bump per write).


async def unlink_bookings_from_stops(db: AsyncSession, stop_ids: list[uuid.UUID]) -> None:
    """Soft-deleted stops keep no booking link: clear it on every booking that points at one.
    The ORM flush bumps each booking's version so the change syncs. The caller flushes."""
    if not stop_ids:
        return
    bookings = await db.scalars(select(Booking).where(Booking.stop_id.in_(stop_ids)))
    for booking in bookings:
        booking.stop_id = None


async def live_days(db: AsyncSession, trip_id: uuid.UUID) -> list[Day]:
    with db.no_autoflush:
        rows = await db.scalars(
            select(Day)
            .where(Day.trip_id == trip_id, Day.deleted_at.is_(None))
            .order_by(Day.position)
        )
        return list(rows)


async def live_stops(db: AsyncSession, day_id: uuid.UUID) -> list[Stop]:
    with db.no_autoflush:
        rows = await db.scalars(
            select(Stop)
            .where(Stop.day_id == day_id, Stop.deleted_at.is_(None))
            .order_by(Stop.position)
        )
        return list(rows)


async def resequence(
    db: AsyncSession, model: type[Day] | type[Stop], placements: list[tuple[Any, uuid.UUID, int]]
) -> None:
    """Give each `(row, parent_id, position)` its place; only rows that differ are written."""
    parent_attr = "trip_id" if model is Day else "day_id"
    changed = [
        (row, parent, pos)
        for row, parent, pos in placements
        if row.position != pos or getattr(row, parent_attr) != parent
    ]
    if not changed:
        return
    with db.no_autoflush:
        await db.execute(
            update(model)
            .where(model.id.in_([row.id for row, _, _ in changed]))
            .values(position=model.position + PARK)
            .execution_options(synchronize_session=False)
        )
    for row, parent, pos in changed:
        set_committed_value(row, "position", row.position + PARK)
        setattr(row, parent_attr, parent)
        row.position = pos
    await db.flush()


async def _stop_outs(db: AsyncSession, stops: list[Stop]) -> list[StopOut]:
    ids = {s.place_id for s in stops}
    places: dict[uuid.UUID, Place] = {}
    if ids:
        rows = await db.scalars(select(Place).where(Place.id.in_(ids)))
        places = {p.id: p for p in rows}
    outs = []
    for s in stops:
        p = places[s.place_id]
        longitude, latitude = p.location
        brief = PlaceBrief(
            id=p.id,
            name=p.name,
            longitude=longitude,
            latitude=latitude,
            country_code=p.country_code,
        )
        fields = {name: getattr(s, name) for name in StopOut.model_fields if name != "place"}
        outs.append(StopOut(place=brief, **fields))
    return outs


def _day_out(day: Day, stops: list[StopOut]) -> DayOut:
    return DayOut(
        id=day.id,
        trip_id=day.trip_id,
        position=day.position,
        title=day.title,
        notes=day.notes,
        overnight_stop_id=day.overnight_stop_id,
        stay_id=day.stay_id,
        lodging_id=day.lodging_id,
        version=day.version,
        created_at=day.created_at,
        updated_at=day.updated_at,
        stops=stops,
    )


async def _get_day(db: AsyncSession, trip_id: uuid.UUID, day_id: uuid.UUID) -> Day:
    day = await db.get(Day, day_id)
    if day is None or day.trip_id != trip_id or day.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")
    return day


async def _get_stop(db: AsyncSession, trip_id: uuid.UUID, stop_id: uuid.UUID) -> Stop:
    stop = await db.get(Stop, stop_id)
    if stop is None or stop.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Stop not found")
    await _get_day(db, trip_id, stop.day_id)  # 404 if the stop's day is gone or in another trip
    return stop


async def list_days(db: AsyncSession, trip_id: uuid.UUID) -> list[DayOut]:
    days = await live_days(db, trip_id)
    stops = await db.scalars(
        select(Stop)
        .where(Stop.day_id.in_([d.id for d in days]), Stop.deleted_at.is_(None))
        .order_by(Stop.day_id, Stop.position)
    )
    all_stops = list(stops)
    by_day: dict[uuid.UUID, list[StopOut]] = {d.id: [] for d in days}
    for stop, out in zip(all_stops, await _stop_outs(db, all_stops), strict=True):
        by_day[stop.day_id].append(out)
    return [_day_out(d, by_day[d.id]) for d in days]


async def _require_stay(db: AsyncSession, trip_id: uuid.UUID, stay_id: uuid.UUID) -> None:
    stay = await db.get(Stay, stay_id)
    if stay is None or stay.trip_id != trip_id or stay.deleted_at is not None:
        raise invalid("stay_id must be a stay of this trip")


async def _flush_new(db: AsyncSession, row: Day | Stop, *, commit: bool, message: str) -> None:
    """Insert a new row; on an id collision raise a conflict.

    With ``commit=False`` the caller owns the transaction, so only a savepoint
    is rolled back and the caller's earlier work survives.
    """
    if commit:
        db.add(row)
        try:
            await db.flush()
        except IntegrityError:
            await db.rollback()
            raise conflict(message) from None
        return
    try:
        async with db.begin_nested():
            db.add(row)
            await db.flush()
    except IntegrityError:
        raise conflict(message) from None


async def create_day(
    db: AsyncSession,
    access: TripAccess,
    routing: Router | None,
    body: DayCreate,
    *,
    commit: bool = True,
    lodging_id: uuid.UUID | None = None,
) -> DayOut:
    """`lodging_id` (sync) attaches the new day to a live lodging in the same transaction, under
    the same rules as a day update."""
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    before = await legs.snapshot(db, trip_id)
    broken_before = (
        await lodgings_service.non_consecutive_lodgings(db, trip_id)
        if lodging_id is not None
        else set()
    )
    if lodging_id is not None:
        await lodgings_service.require_live_lodging(db, trip_id, lodging_id)
    days = await live_days(db, trip_id)
    if body.stay_id is not None:
        await _require_stay(db, trip_id, body.stay_id)
    if body.id is not None and await db.get(Day, body.id) is not None:
        raise conflict("A day with this id already exists")
    values = body.model_dump(exclude_none=True, exclude={"position"})
    day = Day(trip_id=trip_id, position=0, lodging_id=lodging_id, **values)
    order = list(days)
    insert_at(order, day, body.position)
    await resequence(db, Day, [(d, trip_id, i) for i, d in enumerate(order) if d is not day])
    day.position = order.index(day)
    await _flush_new(db, day, commit=commit, message="A day with this id already exists")
    if lodging_id is not None:
        await lodgings_service.require_still_consecutive(db, trip_id, broken_before)
    else:
        i = order.index(day)
        if 0 < i < len(order) - 1:
            before_id, after_id = order[i - 1].lodging_id, order[i + 1].lodging_id
            if before_id is not None and before_id == after_id:
                # A day inserted inside a lodging's run splits it; the new day has no lodging.
                await lodgings_service.split_lodging_at_gap(db, trip_id, before_id)
    await finish(db, access, routing, before, commit=commit)
    await db.refresh(day)
    return _day_out(day, [])


async def update_day(
    db: AsyncSession,
    access: TripAccess,
    routing: Router | None,
    day_id: uuid.UUID,
    body: DayUpdate,
    *,
    commit: bool = True,
    join_neighbour_stay: bool = False,
) -> DayOut:
    """`join_neighbour_stay` (REST): a position change without `stay_id` hands the moved day to
    the stay of its new neighbours when keeping its own would leave a stay's days non-contiguous
    (see `stay_after_move`). Sync sends each renumbered day on its own, so it never sets this:
    the device sends the moved day's `stay_id` itself."""
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    before = await legs.snapshot(db, trip_id)
    day = await _get_day(db, trip_id, day_id)
    changes = body.model_dump(exclude_unset=True)
    position = changes.pop("position", None)
    if "overnight_stop_id" in changes and changes["overnight_stop_id"] is not None:
        stop = await db.get(Stop, changes["overnight_stop_id"])
        if stop is None or stop.deleted_at is not None or stop.day_id != day.id:
            raise invalid("overnight_stop_id must be a stop of this day")
    old_lodging = day.lodging_id
    check_lodgings = "lodging_id" in changes or position is not None
    broken_before = (
        await lodgings_service.non_consecutive_lodgings(db, trip_id) if check_lodgings else set()
    )
    if changes.get("lodging_id") is not None and changes["lodging_id"] != old_lodging:
        await lodgings_service.require_live_lodging(db, trip_id, changes["lodging_id"])
    new_stay = changes.get("stay_id")
    old_stay = day.stay_id
    stay_moved = "stay_id" in changes and new_stay != old_stay
    if new_stay is not None and new_stay != day.stay_id:
        # Re-sending the day's current stay is a no-op, even if that stay was since deleted.
        await _require_stay(db, trip_id, new_stay)
    for field, value in changes.items():
        setattr(day, field, value)
    if position is not None:
        order = [d for d in await live_days(db, trip_id) if d.id != day.id]
        insert_at(order, day, position)
        await resequence(db, Day, [(d, trip_id, i) for i, d in enumerate(order)])
        # A move that breaks a multi-night lodging splits it into consecutive rows instead of
        # refusing (same rule as a day inserted into its run).
        for broken in sorted(
            await lodgings_service.non_consecutive_lodgings(db, trip_id) - broken_before, key=str
        ):
            await lodgings_service.split_lodging_at_gap(db, trip_id, broken)
        if join_neighbour_stay and "stay_id" not in changes:
            joined = stay_after_move(order, day)
            if joined != day.stay_id:
                new_stay, day.stay_id, stay_moved = joined, joined, True
    if stay_moved:
        await _follow_day_stay_change(db, trip_id, old_stay, new_stay)
    if position is not None and join_neighbour_stay:
        await _order_stays_by_days(db, trip_id)
    if check_lodgings:
        await lodgings_service.require_still_consecutive(db, trip_id, broken_before)
    if old_lodging is not None and day.lodging_id != old_lodging:
        await db.flush()
        await lodgings_service.drop_if_empty(db, [old_lodging], datetime.now(UTC))
    await finish(db, access, routing, before, commit=commit)
    await db.refresh(day)
    return _day_out(day, await _stop_outs(db, await live_stops(db, day.id)))


async def delete_day(
    db: AsyncSession,
    access: TripAccess,
    routing: Router | None,
    day_id: uuid.UUID,
    *,
    commit: bool = True,
    keep_private_notes: bool = False,
    spared_notes: Collection[uuid.UUID] = (),
) -> None:
    """`keep_private_notes` (undo deletes, see `has_added_content`): notes move to their
    author's trip note, so the author still reads them and nobody learns they existed, except
    `spared_notes`, which the same push deletes."""
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    before = await legs.snapshot(db, trip_id)
    day = await _get_day(db, trip_id, day_id)
    now = datetime.now(UTC)
    stops = await live_stops(db, day.id)
    for stop in stops:
        stop.deleted_at = now
    day.deleted_at = now
    day.overnight_stop_id = None
    if not keep_private_notes:
        await private_notes.tombstone_for_targets(db, [day.id], [s.id for s in stops])
    else:
        await private_notes.move_to_trip_notes(db, [day.id], [s.id for s in stops], spared_notes)
    await journal_entries.tombstone_for_days(db, [day.id])
    await journal_media.purge_for_days(db, [day.id])
    await unlink_bookings_from_stops(db, [s.id for s in stops])
    await absences.clear_days(db, [day.id])
    await db.flush()
    await lodgings_service.drop_if_empty(db, [day.lodging_id], now)
    rest = [d for d in await live_days(db, trip_id) if d.id != day.id]
    was_last = all(d.position < day.position for d in rest)
    await resequence(db, Day, [(d, trip_id, i) for i, d in enumerate(rest)])
    if day.stay_id is not None:
        await _shrink_stay(db, trip_id, day.stay_id, rest, now)
    trip = access.trip
    if was_last and trip.start_date is not None:
        # Only deleting the last day shortens a dated trip; a middle day leaves the end date.
        end = trip.start_date + timedelta(days=max(len(rest), 1) - 1)
        if trip.end_date != end:
            trip.end_date = end
    await finish(db, access, routing, before, commit=commit)


async def has_uploaded_content(db: AsyncSession, day_id: uuid.UUID) -> bool:
    """Whether a photo or a GPX track hangs on the day (both are online only, so a device that
    undoes an apply cannot see them). The caller holds FOR UPDATE on the day row, so nothing
    can be uploaded to it before its delete commits."""
    for query in (
        select(JournalPhoto.id).where(JournalPhoto.day_id == day_id),
        select(TripTrack.id).where(TripTrack.day_id == day_id),
    ):
        if await db.scalar(query.limit(1)) is not None:
            return True
    return False


async def has_added_content(
    db: AsyncSession,
    user_id: uuid.UUID,
    day_ids: list[uuid.UUID],
    stop_ids: list[uuid.UUID],
    spared: set[uuid.UUID],
) -> bool:
    """Whether deleting these days and stops would destroy something added to them: photos, a
    track, journal notes, absences, further stops, booking links or the user's own private note.
    Other members' private notes never count (the answer would reveal them; the delete keeps
    them). `spared`: rows the same push deletes or moves away anyway. The caller holds FOR UPDATE
    on the day and stop rows, so nothing that references them can be committed before its delete.
    """
    checks = [
        select(JournalPhoto.id).where(JournalPhoto.day_id.in_(day_ids)),
        select(TripTrack.id).where(TripTrack.day_id.in_(day_ids)),
        select(JournalEntry.id).where(
            JournalEntry.day_id.in_(day_ids),
            JournalEntry.deleted_at.is_(None),
            JournalEntry.id.not_in(spared),
        ),
        select(DayAbsence.id).where(
            DayAbsence.day_id.in_(day_ids),
            DayAbsence.deleted_at.is_(None),
            DayAbsence.id.not_in(spared),
        ),
        select(Stop.id).where(
            Stop.day_id.in_(day_ids),
            Stop.deleted_at.is_(None),
            Stop.id.not_in(spared | set(stop_ids)),
        ),
        select(Booking.id).where(
            Booking.stop_id.in_(stop_ids),
            Booking.deleted_at.is_(None),
            Booking.id.not_in(spared),
        ),
        select(PrivateNote.id).where(
            PrivateNote.author_user_id == user_id,
            or_(PrivateNote.day_id.in_(day_ids), PrivateNote.stop_id.in_(stop_ids)),
            PrivateNote.deleted_at.is_(None),
            PrivateNote.id.not_in(spared),
        ),
    ]
    for query in checks:
        if await db.scalar(query.limit(1)) is not None:
            return True
    return False


def stay_after_move(order: list[Day], day: Day) -> uuid.UUID | None:
    """The stay a day moved to `order` belongs to, so every stay keeps one contiguous block: it
    keeps its own stay when a neighbour has it (or it is that stay's only day), joins the stay
    on both sides when it lands inside another stay's block, else the stay before it (the one
    after at the start), else none. Mirror of `stayAfterMove` in the frontend `local.ts`."""
    i = order.index(day)
    before = order[i - 1].stay_id if i > 0 else None
    after = order[i + 1].stay_id if i + 1 < len(order) else None
    own = day.stay_id
    if before is not None and before == after:
        return before
    if own is not None and own in (before, after):
        return own
    if own is None or not any(d is not day and d.stay_id == own for d in order):
        return own
    return before if before is not None else after


async def _order_stays_by_days(db: AsyncSession, trip_id: uuid.UUID) -> None:
    """A stay moved with its only day: stay order follows the day order again (skipped while a
    stay has no days, its slot is not derivable)."""
    await db.flush()
    stays = await live_stays(db, trip_id)
    first: dict[uuid.UUID, int] = {}
    for d in await live_days(db, trip_id):
        if d.stay_id is not None:
            first.setdefault(d.stay_id, d.position)
    if not stays or any(s.id not in first for s in stays):
        return
    ordered = sorted(stays, key=lambda s: first[s.id])
    if ordered != stays:
        await resequence_stays(db, ordered)


async def _follow_day_stay_change(
    db: AsyncSession, trip_id: uuid.UUID, old_stay: uuid.UUID | None, new_stay: uuid.UUID | None
) -> None:
    """A day moved between stays: both stays' nights follow their live day counts (an emptied
    old stay is soft-deleted, like after delete_day)."""
    await db.flush()
    days = await live_days(db, trip_id)
    if old_stay is not None:
        await _shrink_stay(db, trip_id, old_stay, days, datetime.now(UTC))
    if new_stay is not None:
        stay = await db.get(Stay, new_stay)
        if stay is not None and stay.trip_id == trip_id and stay.deleted_at is None:
            nights = sum(1 for d in days if d.stay_id == new_stay)
            if stay.nights != nights:
                stay.nights = nights
                await db.flush()


async def _shrink_stay(
    db: AsyncSession, trip_id: uuid.UUID, stay_id: uuid.UUID, rest: list[Day], now: datetime
) -> None:
    """A stay of N nights owns N days: after a day of it is deleted its nights follow the live
    day count, and a stay left without days is soft-deleted (later stays move up)."""
    stay = await db.get(Stay, stay_id)
    if stay is None or stay.trip_id != trip_id or stay.deleted_at is not None:
        return
    left = sum(1 for d in rest if d.stay_id == stay_id)
    if left > 0:
        if stay.nights != left:  # an equal assignment would still bump the version
            stay.nights = left
            await db.flush()
        return
    stay.deleted_at = now
    await db.flush()
    await resequence_stays(db, [s for s in await live_stays(db, trip_id) if s.id != stay_id])


async def _require_place(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> None:
    if not await place_rules.stop_place_allowed(db, trip_id, place_id):
        raise invalid("place_id does not exist")


async def create_stop(
    db: AsyncSession,
    access: TripAccess,
    routing: Router | None,
    day_id: uuid.UUID,
    body: StopCreate,
    *,
    commit: bool = True,
) -> StopOut:
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    before = await legs.snapshot(db, trip_id)
    day = await _get_day(db, trip_id, day_id)
    await _require_place(db, trip_id, body.place_id)
    stops = await live_stops(db, day.id)
    if body.id is not None and await db.get(Stop, body.id) is not None:
        raise conflict("A stop with this id already exists")
    values = body.model_dump(exclude_none=True, exclude={"position"})
    stop = Stop(day_id=day.id, position=0, **values)
    order = list(stops)
    insert_at(order, stop, body.position)
    await resequence(db, Stop, [(s, day.id, i) for i, s in enumerate(order) if s is not stop])
    stop.position = order.index(stop)
    await _flush_new(db, stop, commit=commit, message="A stop with this id already exists")
    await finish(db, access, routing, before, commit=commit)
    await db.refresh(stop)
    return (await _stop_outs(db, [stop]))[0]


async def update_stop(
    db: AsyncSession,
    access: TripAccess,
    routing: Router | None,
    stop_id: uuid.UUID,
    body: StopUpdate,
    *,
    commit: bool = True,
) -> StopOut:
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    before = await legs.snapshot(db, trip_id)
    stop = await _get_stop(db, trip_id, stop_id)
    changes = body.model_dump(exclude_unset=True)
    target_day_id = changes.pop("day_id", None) or stop.day_id
    position = changes.pop("position", None)
    if "place_id" in changes:
        await _require_place(db, trip_id, changes["place_id"])
        # The confirmation was for the old place; one sent along is for the new place.
        if changes["place_id"] != stop.place_id:
            changes.setdefault("hours_confirmed_for", None)
    old_day = await _get_day(db, trip_id, stop.day_id)
    target_day = await _get_day(db, trip_id, target_day_id)
    for field, value in changes.items():
        setattr(stop, field, value)
    moved_day = target_day.id != stop.day_id
    if moved_day or position is not None:
        if old_day.overnight_stop_id == stop.id and moved_day:
            old_day.overnight_stop_id = None
        placements: list[tuple[Any, uuid.UUID, int]] = []
        if moved_day:
            source = [s for s in await live_stops(db, old_day.id) if s.id != stop.id]
            placements += [(s, old_day.id, i) for i, s in enumerate(source)]
        order = [s for s in await live_stops(db, target_day.id) if s.id != stop.id]
        insert_at(order, stop, position)
        placements += [(s, target_day.id, i) for i, s in enumerate(order)]
        # One call, so the moved stop is parked before its old neighbours shift into its slot.
        await resequence(db, Stop, placements)
    dirty = frozenset({stop.id}) if "place_id" in changes else frozenset()
    await finish(db, access, routing, before, dirty, commit)
    await db.refresh(stop)
    return (await _stop_outs(db, [stop]))[0]


async def delete_stop(
    db: AsyncSession,
    access: TripAccess,
    routing: Router | None,
    stop_id: uuid.UUID,
    *,
    commit: bool = True,
    keep_private_notes: bool = False,
    spared_notes: Collection[uuid.UUID] = (),
) -> None:
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    before = await legs.snapshot(db, trip_id)
    stop = await _get_stop(db, trip_id, stop_id)
    day = await _get_day(db, trip_id, stop.day_id)
    stop.deleted_at = datetime.now(UTC)
    if day.overnight_stop_id == stop.id:
        day.overnight_stop_id = None
    if not keep_private_notes:
        await private_notes.tombstone_for_targets(db, [], [stop.id])
    else:
        await private_notes.move_to_trip_notes(db, [], [stop.id], spared_notes)
    await unlink_bookings_from_stops(db, [stop.id])
    await db.flush()
    rest = [s for s in await live_stops(db, day.id) if s.id != stop.id]
    await resequence(db, Stop, [(s, day.id, i) for i, s in enumerate(rest)])
    await finish(db, access, routing, before, commit=commit)
