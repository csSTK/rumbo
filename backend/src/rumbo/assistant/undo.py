"""The undo plan of a confirm: sync-push-shaped changes that revert the applied ops.

`snapshot` reads the trip before the ops run, `build` reads it again afterwards and returns the
changes (each `base_version` is the row's version after the confirm) plus the touched days' state.
A proposal with an add_stay, add_transport or set_stay_nights shrink op is not undoable (undo is
null). The changes run in reverse op order; a change that renumbers neighbours (a delete) bumps
their versions, so a later change on such a neighbour can come back as a sync conflict instead of
a silent overwrite. The sync push does not run the list in order: it sorts by table (`TABLES`
order: trips, places, stays, lodgings, days, stops, ..., expenses, checklist_items) and then by
list index, so only the order within one table is the order built here. That puts a days change
that points at a stop created in the same push (the overnight restore) before the stop: the server
rejects it, so the client must push it after the stop exists (a follow-up push).
"""

import uuid
from dataclasses import dataclass, field
from datetime import date
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant.schemas import AppliedDay, AppliedStop, UndoChange
from rumbo.assistant.tools.proposals import (
    AddChecklistItems,
    AddExpense,
    AddStay,
    AddStop,
    AddTransport,
    MoveStop,
    RemoveStop,
    RenameDay,
    SetLodging,
    SetStayNights,
)
from rumbo.bookings.models import Booking
from rumbo.budget.models import Expense
from rumbo.checklist.models import ChecklistItem
from rumbo.trips.models import Day, Lodging, Stay, Stop, Trip


@dataclass
class Snapshot:
    """The trip's live days, stops, stays and lodgings before the ops ran."""

    days: dict[uuid.UUID, dict[str, Any]]
    stops: dict[uuid.UUID, dict[str, Any]]
    stay_nights: dict[uuid.UUID, int]
    lodgings: dict[uuid.UUID, dict[str, Any]]
    end_date: date | None = None  # the trip's end date (stay growth moves it)
    booked_stops: set[uuid.UUID] = field(default_factory=set)  # stops a live booking links


@dataclass
class Created:
    """Ids the ops created, by op index (set while applying)."""

    ids: dict[int, list[uuid.UUID]] = field(default_factory=dict)

    def add(self, index: int, id: uuid.UUID) -> None:
        self.ids.setdefault(index, []).append(id)


async def snapshot(db: AsyncSession, trip_id: uuid.UUID) -> Snapshot:
    days = {
        d.id: {
            "position": d.position,
            "title": d.title,
            "lodging_id": d.lodging_id,
            "overnight_stop_id": d.overnight_stop_id,
        }
        for d in await db.scalars(
            select(Day)
            .where(Day.trip_id == trip_id, Day.deleted_at.is_(None))
            .order_by(Day.position)
        )
    }
    stop_rows = await db.scalars(
        select(Stop).where(Stop.day_id.in_(list(days)), Stop.deleted_at.is_(None))
    )
    stops = {
        s.id: {
            "day_id": s.day_id,
            "position": s.position,
            "place_id": s.place_id,
            "kind": s.kind,
            "planned_arrival": s.planned_arrival,
            "planned_departure": s.planned_departure,
            "duration_minutes": s.duration_minutes,
            "notes": s.notes,
            "hours_confirmed_for": s.hours_confirmed_for,
        }
        for s in stop_rows
    }
    stays = {
        s.id: s.nights
        for s in await db.scalars(
            select(Stay).where(Stay.trip_id == trip_id, Stay.deleted_at.is_(None))
        )
    }
    lodgings = {
        x.id: {"place_id": x.place_id, "notes": x.notes, "booking_id": x.booking_id}
        for x in await db.scalars(
            select(Lodging).where(Lodging.trip_id == trip_id, Lodging.deleted_at.is_(None))
        )
    }
    end_date = await db.scalar(select(Trip.end_date).where(Trip.id == trip_id))
    booked = set(
        await db.scalars(
            select(Booking.stop_id).where(
                Booking.trip_id == trip_id,
                Booking.deleted_at.is_(None),
                Booking.stop_id.is_not(None),
            )
        )
    )
    return Snapshot(days, stops, stays, lodgings, end_date, {s for s in booked if s is not None})


def undoable(ops: list[Any], before: Snapshot) -> bool:
    for op in ops:
        if isinstance(op, AddStay | AddTransport):
            return False
        if isinstance(op, SetStayNights) and op.nights < before.stay_nights.get(op.stay_id, 0):
            return False
        if isinstance(op, RemoveStop) and op.stop_id in before.booked_stops:
            return False  # the booking link is not restored, so the stop is not either
    return True


async def _versions(db: AsyncSession, model: Any, ids: set[uuid.UUID]) -> dict[uuid.UUID, int]:
    if not ids:
        return {}
    rows = await db.execute(
        select(model.id, model.version)
        .where(model.id.in_(ids))
        .execution_options(populate_existing=True)
    )
    return {row[0]: row[1] for row in rows}


def _change(
    table: str,
    id: uuid.UUID,
    base: int | None,
    data: dict[str, Any] | None = None,
    deleted: bool = False,
) -> UndoChange:
    return UndoChange(table=table, id=id, base_version=base, deleted=deleted, data=data or {})


def _stop_data(row: dict[str, Any]) -> dict[str, Any]:
    out = {
        "day_id": str(row["day_id"]),
        "place_id": str(row["place_id"]),
        "kind": row["kind"],
        "position": row["position"],
        "duration_minutes": row["duration_minutes"],
        "notes": row["notes"],
    }
    for key in ("planned_arrival", "planned_departure", "hours_confirmed_for"):
        out[key] = row[key].isoformat() if row[key] is not None else None
    return out


async def _lodging_undo(
    db: AsyncSession,
    trip_id: uuid.UUID,
    op: SetLodging,
    created: list[uuid.UUID],
    before: Snapshot,
    after_days: dict[uuid.UUID, dict[str, Any]],
    versions: dict[uuid.UUID, int],
) -> tuple[list[UndoChange], set[uuid.UUID]]:
    """Revert one set_lodging. A lodging whose day set changed is recreated (new id) and its old
    days linked to it: single-day moves cannot always keep a lodging consecutive and non-empty.
    Returns the changes and the days whose lodging link changed."""
    lodging_id = created[0] if created else op.lodging_id
    if lodging_id is None:
        return [], set()
    changed = {
        d for d, row in before.days.items() if after_days[d]["lodging_id"] != row["lodging_id"]
    }
    old_days = sorted(
        (d for d, row in before.days.items() if row["lodging_id"] == lodging_id),
        key=lambda d: before.days[d]["position"],
    )
    now_days = sorted(
        (d for d, row in after_days.items() if row["lodging_id"] == lodging_id),
        key=lambda d: before.days[d]["position"],
    )
    day_versions = await _versions(db, Day, set(old_days) | set(now_days))
    out: list[UndoChange] = []
    if op.lodging_id is None:  # created: unlink its days, then delete it
        out += [_change("days", d, day_versions[d], {"lodging_id": None}) for d in now_days]
        out.append(_change("lodgings", lodging_id, versions[lodging_id], deleted=True))
        return out, changed
    old = before.lodgings[lodging_id]
    if old_days == now_days:  # only the place or notes changed
        if op.place_id is not None and old["place_id"] != op.place_id:
            out.append(
                _change(
                    "lodgings", lodging_id, versions[lodging_id], {"place_id": str(old["place_id"])}
                )
            )
        return out, changed
    # removed or moved to other days: unlink what it has now, recreate it, link the old days
    out += [_change("days", d, day_versions[d], {"lodging_id": None}) for d in now_days]
    fresh = uuid.uuid4()
    out.append(
        _change(
            "lodgings",
            fresh,
            None,
            {
                "trip_id": str(trip_id),
                "place_id": str(old["place_id"]),
                "notes": old["notes"],
                "booking_id": str(old["booking_id"]) if old["booking_id"] else None,
            },
        )
    )
    for d in old_days:
        base = day_versions[d] + (1 if d in now_days else 0)  # the unlink above bumped it
        out.append(_change("days", d, base, {"lodging_id": str(fresh)}))
    return out, changed


async def build(
    db: AsyncSession,
    trip_id: uuid.UUID,
    ops: list[Any],
    before: Snapshot,
    created: Created,
) -> tuple[list[UndoChange] | None, list[AppliedDay]]:
    """The undo changes (None when not undoable) and the touched days' state after the ops."""
    after = await snapshot(db, trip_id)
    touched: set[uuid.UUID] = set()
    for op in ops:
        match op:
            case AddStop():
                touched.add(op.day_id)
            case RemoveStop():
                touched.add(before.stops[op.stop_id]["day_id"])
            case MoveStop():
                touched.add(before.stops[op.stop_id]["day_id"])
                touched.add(op.day_id or before.stops[op.stop_id]["day_id"])
            case RenameDay():
                touched.add(op.day_id)
            case SetStayNights():
                touched |= set(after.days) - set(before.days)
            case _:
                pass
    plan: list[UndoChange] | None = None
    lodging_days: set[uuid.UUID] = set()
    versions: dict[str, dict[uuid.UUID, int]] = {}
    # A removed day cannot come back, whatever the stay row's nights said before.
    if undoable(ops, before) and before.days.keys() <= after.days.keys():
        wanted: dict[Any, set[uuid.UUID]] = {Stop: set(), Day: set(), Stay: set(), Lodging: set()}
        wanted[Expense] = set()
        wanted[ChecklistItem] = set()
        for index, op in enumerate(ops):
            new = set(created.ids.get(index, []))
            match op:
                case AddStop():
                    wanted[Stop] |= new
                case MoveStop():
                    wanted[Stop].add(op.stop_id)
                case RenameDay():
                    wanted[Day].add(op.day_id)
                case RemoveStop():
                    wanted[Day].add(before.stops[op.stop_id]["day_id"])
                case SetStayNights():
                    wanted[Stay].add(op.stay_id)
                    wanted[Day] |= set(after.days) - set(before.days)
                case AddChecklistItems():
                    wanted[ChecklistItem] |= new
                case AddExpense():
                    wanted[Expense] |= new
                case SetLodging():
                    wanted[Lodging] |= new
                    if op.lodging_id is not None:
                        wanted[Lodging].add(op.lodging_id)
                case _:
                    pass
        versions = {m.__name__: await _versions(db, m, found) for m, found in wanted.items()}
        growth_undone = False
        deletes: list[UndoChange] = []  # created rows first: nothing renumbers the rest
        changes: list[UndoChange] = []
        creates: list[UndoChange] = []  # recreated rows last
        for index in reversed(range(len(ops))):
            op = ops[index]
            ids = created.ids.get(index, [])
            match op:
                case AddStop():
                    deletes += [_change("stops", i, versions["Stop"][i], deleted=True) for i in ids]
                case RemoveStop():
                    row = before.stops[op.stop_id]
                    fresh_stop = uuid.uuid4()
                    creates.append(_change("stops", fresh_stop, None, _stop_data(row)))
                    day_id = row["day_id"]
                    if before.days[day_id]["overnight_stop_id"] == op.stop_id:
                        # after the create above (same list, so after it within one push)
                        creates.append(
                            _change(
                                "days",
                                day_id,
                                versions["Day"][day_id],
                                {"overnight_stop_id": str(fresh_stop)},
                            )
                        )
                case MoveStop():
                    row = before.stops[op.stop_id]
                    base = versions["Stop"][op.stop_id]
                    # sync keeps `position` when `day_id` changes too (`SyncTable.keep_with`)
                    data = {"day_id": str(row["day_id"]), "position": row["position"]}
                    changes.append(_change("stops", op.stop_id, base, data))
                case RenameDay():
                    title = before.days[op.day_id]["title"]
                    changes.append(
                        _change("days", op.day_id, versions["Day"][op.day_id], {"title": title})
                    )
                case AddChecklistItems():
                    deletes += [
                        _change("checklist_items", i, versions["ChecklistItem"][i], deleted=True)
                        for i in reversed(ids)
                    ]
                case AddExpense():
                    deletes += [
                        _change("expenses", i, versions["Expense"][i], deleted=True) for i in ids
                    ]
                case SetLodging():
                    lodging_changes, days = await _lodging_undo(
                        db, trip_id, op, ids, before, after.days, versions["Lodging"]
                    )
                    changes += lodging_changes
                    lodging_days |= days
                case SetStayNights():
                    stay_id = op.stay_id
                    changes.append(
                        _change(
                            "stays",
                            stay_id,
                            versions["Stay"][stay_id],
                            {"nights": before.stay_nights[stay_id]},
                        )
                    )
                    if growth_undone:  # the days of every extended stay go once, last first
                        continue
                    growth_undone = True
                    appended = sorted(
                        set(after.days) - set(before.days),
                        key=lambda d: after.days[d]["position"],
                        reverse=True,
                    )
                    changes += [
                        _change("days", d, versions["Day"][d], deleted=True) for d in appended
                    ]
                    if appended and before.end_date != after.end_date:
                        # growth extended the end date; deleting days never shrinks it again
                        trip_version = (await _versions(db, Trip, {trip_id}))[trip_id]
                        end = before.end_date.isoformat() if before.end_date else None
                        changes.append(_change("trips", trip_id, trip_version, {"end_date": end}))
                case _:
                    pass
        # a later position first: deleting a stop never shifts one that is still to be deleted
        deletes.sort(key=lambda c: -after.stops.get(c.id, {}).get("position", 0))
        plan = deletes + changes + creates
        # several changes on one day row (rename, lodging, overnight): each applied one bumps it
        seen: dict[uuid.UUID, int] = {}
        for c in plan:
            if c.table != "days" or c.base_version is None:
                continue
            if c.id in seen and "overnight_stop_id" in c.data:
                c.base_version += seen[c.id]
            seen[c.id] = seen.get(c.id, 0) + 1
    touched |= lodging_days
    return plan, await _applied_days(db, after, touched)


async def _applied_days(
    db: AsyncSession, after: Snapshot, touched: set[uuid.UUID]
) -> list[AppliedDay]:
    live = sorted((d for d in touched if d in after.days), key=lambda d: after.days[d]["position"])
    day_versions = await _versions(db, Day, set(live))
    stop_versions = await _versions(
        db, Stop, {s for s, row in after.stops.items() if row["day_id"] in live}
    )
    lodging_versions = await _versions(
        db, Lodging, {lid for d in live if (lid := after.days[d]["lodging_id"]) is not None}
    )
    return [
        AppliedDay(
            day_id=d,
            version=day_versions[d],
            lodging_id=after.days[d]["lodging_id"],
            lodging_version=lodging_versions.get(after.days[d]["lodging_id"]),
            stops=[
                AppliedStop(id=s, version=stop_versions[s])
                for s, row in sorted(after.stops.items(), key=lambda kv: kv[1]["position"])
                if row["day_id"] == d
            ],
        )
        for d in live
    ]
