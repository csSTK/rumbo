"""Preview of a pending proposal: what the selected ops would change, simulated and never saved.

The itinerary ops (add/move/remove stop, rename day) run through the same services as confirm,
inside a SAVEPOINT that is always rolled back: nothing is committed and no leg is stored. New leg
pairs are routed first (capped, errors fall back to a straight line), then the simulation runs
once more with those legs added inside the savepoint, so the feasibility checks see them. Routing
happens between the two passes so no trip lock is held while waiting for the router.

Ops that give no day entries are not simulated: the skeleton ops (add_stay, add_transport,
set_stay_nights; they change the trip's days, not a day's plan), set_lodging and add_expense (their
services commit by themselves, so they must never run here) and add_checklist_items.
"""

import uuid
from collections import defaultdict
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Literal

from fastapi import HTTPException, Request, status
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant import apply, undo
from rumbo.assistant.schemas import (
    PreviewDay,
    PreviewLine,
    PreviewMoved,
    PreviewOut,
    PreviewStop,
    PreviewWarning,
)
from rumbo.assistant.tools.proposals import AddStop, MoveStop, RemoveStop, RenameDay
from rumbo.auth.models import User
from rumbo.common.errors import CodedHTTPException
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings
from rumbo.integrations.routing import (
    LonLat,
    Profile,
    RoutedLeg,
    Router,
    RoutingError,
    RoutingNotConfiguredError,
    RoutingQuotaError,
    VehicleDimensions,
)
from rumbo.planner.schemas import IssueOut
from rumbo.planner.service import check_trip
from rumbo.pois.charging import polyline_length_m
from rumbo.pois.place_names import place_name_expr
from rumbo.trips import legs
from rumbo.trips.access import get_trip_access
from rumbo.trips.models import Day, Place, RouteLeg, Stop, Trip

SIMULATED = (AddStop, MoveStop, RemoveStop, RenameDay)
MAX_ROUTED_PAIRS = 10  # new leg pairs sent to the router; the rest is a straight-line estimate
_WINDOW_SECONDS = 3600
# Straight-line estimate of a leg: a road detour factor on the crow-flies distance and a speed.
_ESTIMATE = {"drive": (1.3, 70.0), "walk": (1.25, 4.5)}  # (detour, km/h)

Mode = Literal["drive", "walk"]
_CoordKey = tuple[LonLat, LonLat, str | None]


@dataclass(frozen=True)
class _Leg:
    distance_m: int
    duration_s: int
    geometry: list[LonLat] | None  # None: straight-line estimate


@dataclass(frozen=True)
class _StopRow:
    day_id: uuid.UUID
    position: int
    name: str | None
    lat: float
    lon: float


@dataclass
class _State:
    days: dict[uuid.UUID, int]  # day id -> position
    stops: dict[uuid.UUID, _StopRow]
    order: dict[uuid.UUID, list[uuid.UUID]]  # day id -> stop ids in order
    minutes: dict[uuid.UUID, float]  # day id -> travel minutes of the legs ending there
    issues: list[IssueOut]


def _limiter(request: Request, settings: Settings) -> RateLimiter:
    state = request.app.state
    if not hasattr(state, "preview_limiter"):
        state.preview_limiter = RateLimiter(settings.assistant_preview_rate_limit, _WINDOW_SECONDS)
    limiter: RateLimiter = state.preview_limiter
    return limiter


def _coord_key(pair: legs.Pair) -> _CoordKey:
    return (pair.origin, pair.destination, pair.origin_end)


def _estimate(pair: legs.Pair, mode: Mode) -> _Leg:
    detour, kmh = _ESTIMATE[mode]
    distance = polyline_length_m([pair.origin, pair.destination]) * detour
    return _Leg(round(distance), round(distance / (kmh / 3.6)), None)


async def _snapshot(db: AsyncSession, trip_id: uuid.UUID, trip: Trip) -> _State:
    await db.flush()
    days = {
        d.id: d.position
        for d in await db.scalars(
            select(Day).where(Day.trip_id == trip_id, Day.deleted_at.is_(None))
        )
    }
    rows = await db.execute(
        select(Stop.id, Stop.day_id, Stop.position, place_name_expr(Place), Place.location)
        .join(Place, Place.id == Stop.place_id)
        .where(Stop.day_id.in_(list(days)), Stop.deleted_at.is_(None))
        .order_by(Stop.position)
    )
    stops: dict[uuid.UUID, _StopRow] = {}
    order: dict[uuid.UUID, list[uuid.UUID]] = defaultdict(list)
    for stop_id, day_id, position, name, location in rows:
        stops[stop_id] = _StopRow(day_id, position, name, float(location[1]), float(location[0]))
        order[day_id].append(stop_id)
    leg_stop = func.coalesce(RouteLeg.to_stop_id, RouteLeg.from_stop_id)
    totals = await db.execute(
        select(Stop.day_id, func.sum(RouteLeg.duration_s))
        .join(Stop, Stop.id == leg_stop)
        .where(
            RouteLeg.trip_id == trip_id,
            RouteLeg.deleted_at.is_(None),
            Stop.deleted_at.is_(None),
        )
        .group_by(Stop.day_id)
    )
    minutes = {day_id: float(total) / 60 for day_id, total in totals}
    return _State(days, stops, dict(order), minutes, await check_trip(db, trip))


def _warning(issue: IssueOut) -> PreviewWarning:
    return PreviewWarning(
        code=issue.code, severity=issue.severity, message=issue.message, params=dict(issue.params)
    )


def _issue_key(issue: IssueOut) -> tuple[str, uuid.UUID | None, str]:
    """Compared by code, day and params (stop ids differ between the two runs)."""
    return (issue.code, issue.day_id, repr(sorted(issue.params.items(), key=lambda kv: kv[0])))


async def _apply_sim(
    db: AsyncSession, user: User, trip_id: uuid.UUID, ops: list[Any]
) -> tuple[Any, undo.Created, list[legs.Pair]]:
    """Runs the ops inside the open savepoint: flushed, never committed. Returns the access, the
    ids the ops created (by position in `ops`) and the new leg pairs."""
    access = await get_trip_access(db, user, trip_id)
    before = await legs.snapshot(db, trip_id)
    created = undo.Created()
    await apply._apply_ops(db, access, ops, created)
    return access, created, await legs.prepare(db, trip_id, before)


async def _route(
    router: Router,
    profile: Profile | None,
    dimensions: VehicleDimensions | None,
    pairs: list[legs.Pair],
    mode: Mode,
) -> dict[_CoordKey, _Leg]:
    """Routes the first MAX_ROUTED_PAIRS pairs, estimates the rest and every failed one."""
    out: dict[_CoordKey, _Leg] = {}
    routing = True
    for index, pair in enumerate(pairs):
        estimate = _estimate(pair, mode)
        if not routing or index >= MAX_ROUTED_PAIRS or profile is None:
            out[_coord_key(pair)] = estimate
            continue
        try:
            routed = await router.route(
                pair.origin, pair.destination, profile, dimensions=dimensions
            )
        except RoutingNotConfiguredError, RoutingQuotaError:
            routing = False  # every remaining call would fail the same way
            routed = None
        except RoutingError:
            routed = None
        if isinstance(routed, RoutedLeg):
            out[_coord_key(pair)] = _Leg(routed.distance_m, routed.duration_s, routed.geometry)
        else:
            out[_coord_key(pair)] = estimate
    return out


def _lines(
    pairs: list[legs.Pair],
    live: dict[tuple[uuid.UUID | None, uuid.UUID | None], RouteLeg],
    stops: dict[uuid.UUID, _StopRow],
    affected: set[uuid.UUID],
    mode: Mode | None,
) -> dict[uuid.UUID, list[PreviewLine]]:
    out: dict[uuid.UUID, list[PreviewLine]] = defaultdict(list)
    for pair in pairs:
        to_stop = stops.get(pair.to_id) if pair.to_id else None
        if to_stop is None or to_stop.day_id not in affected:
            continue
        leg = live.get(pair.key)
        if pair.transfer:
            line = PreviewLine(
                mode="transfer", estimated=True, geometry=[pair.origin, pair.destination]
            )
        elif leg is not None and leg.geometry:
            line = PreviewLine(
                mode="walk" if leg.mode == "walk" else "drive",
                estimated=False,
                geometry=[(float(x), float(y)) for x, y in leg.geometry],
            )
        else:
            line = PreviewLine(mode=mode, estimated=True, geometry=[pair.origin, pair.destination])
        out[to_stop.day_id].append(line)
    return out


def _point(row: _StopRow, op_index: int | None, stop_id: uuid.UUID | None) -> dict[str, Any]:
    return {
        "op_index": op_index,
        "stop_id": stop_id,
        "day_id": row.day_id,
        "name": row.name,
        "lat": row.lat,
        "lon": row.lon,
    }


async def preview(
    db: AsyncSession,
    user: User,
    message_id: uuid.UUID,
    router: Router,
    request: Request,
    settings: Settings,
    op_indexes: list[int] | None,
) -> PreviewOut:
    message, session = await apply._load_pending(db, user, message_id)
    access = await get_trip_access(db, user, session.trip_id)  # any member, viewers too
    trip_id = access.trip.id
    proposal = message.proposal or {}
    indexes = apply._select_ops(proposal.get("ops"), op_indexes)
    try:
        ops = await apply.load_ops(db, session, access, user, message, indexes)
    except apply.StaleProposal, ValidationError:
        raise HTTPException(status.HTTP_409_CONFLICT, apply.STALE_MESSAGE) from None  # not rejected
    if len(ops) != len(indexes):
        raise HTTPException(status.HTTP_409_CONFLICT, apply.STALE_MESSAGE)

    sim = [(i, op) for i, op in zip(indexes, ops, strict=True) if isinstance(op, SIMULATED)]
    skipped = [i for i in indexes if i not in {s[0] for s in sim}]
    profile = legs.routing_profile(access.trip.travel_style, access.trip.vehicle_profile)
    mode: Mode | None = None if profile is None else ("walk" if profile == "foot" else "drive")
    out = PreviewOut(
        mode=mode,
        op_indexes=indexes,
        unsimulated_op_indexes=skipped,
        days=[],
        added_stops=[],
        removed_stops=[],
        moved_stops=[],
    )
    if not sim:
        return out
    if not _limiter(request, settings).allow(str(user.id)):
        raise CodedHTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "rate_limited",
            "Too many previews, try again later",
            {"Retry-After": str(_WINDOW_SECONDS)},
        )
    sim_ops = [op for _, op in sim]
    # Read now: a savepoint rollback may expire the Trip row, and a lazy load would then fail.
    dimensions = legs.routing_dimensions(access.trip)

    # Pass 1: find the new leg pairs, then give the lock back before routing.
    nested = await db.begin_nested()
    try:
        _, _, pairs = await _apply_sim(db, user, trip_id, sim_ops)
    except HTTPException:
        raise HTTPException(status.HTTP_409_CONFLICT, apply.STALE_MESSAGE) from None
    finally:
        if nested.is_active:
            await nested.rollback()
    new_legs = await _route(router, profile, dimensions, pairs, mode or "drive")

    # Pass 2: the same ops again with the new legs in place, measured before and after.
    nested = await db.begin_nested()
    try:
        before_access = await get_trip_access(db, user, trip_id)
        before = await _snapshot(db, trip_id, before_access.trip)
        access, created, pairs = await _apply_sim(db, user, trip_id, sim_ops)
        if mode is not None:
            now = datetime.now(UTC)
            for pair in pairs:
                leg = new_legs.get(_coord_key(pair)) or _estimate(pair, mode)
                db.add(
                    RouteLeg(
                        trip_id=trip_id,
                        from_stop_id=pair.from_id,
                        to_stop_id=pair.to_id,
                        origin_end=pair.origin_end,
                        mode=mode,
                        distance_m=leg.distance_m,
                        duration_s=leg.duration_s,
                        geometry=leg.geometry,
                        toll_countries=[],
                        computed_at=now,
                    )
                )
        after = await _snapshot(db, trip_id, access.trip)
        live = {
            (leg.from_stop_id, leg.to_stop_id): leg
            for leg in await db.scalars(
                select(RouteLeg).where(RouteLeg.trip_id == trip_id, RouteLeg.deleted_at.is_(None))
            )
        }
        all_pairs = await legs.consecutive_pairs(db, trip_id)
        out = _summary(out, before, after, created, sim, all_pairs, live, mode)
    except HTTPException:
        raise HTTPException(status.HTTP_409_CONFLICT, apply.STALE_MESSAGE) from None
    finally:
        if nested.is_active:
            await nested.rollback()
    return out


def _summary(
    out: PreviewOut,
    before: _State,
    after: _State,
    created: undo.Created,
    sim: list[tuple[int, Any]],
    all_pairs: list[legs.Pair],
    live: dict[tuple[uuid.UUID | None, uuid.UUID | None], RouteLeg],
    mode: Mode | None,
) -> PreviewOut:
    added_by_key = {_issue_key(i): i for i in after.issues if i.day_id is not None}
    cleared_by_key = {_issue_key(i): i for i in before.issues if i.day_id is not None}
    added = {k: v for k, v in added_by_key.items() if k not in cleared_by_key}
    cleared = {k: v for k, v in cleared_by_key.items() if k not in added_by_key}

    affected: set[uuid.UUID] = set()
    for day_id in set(before.order) | set(after.order):
        if before.order.get(day_id, []) != after.order.get(day_id, []):
            affected.add(day_id)
    affected |= {i.day_id for i in [*added.values(), *cleared.values()] if i.day_id}

    lines = _lines(all_pairs, live, after.stops, affected, mode)
    days = []
    for day_id in sorted(affected, key=lambda d: after.days.get(d, before.days.get(d, 0))):
        number = after.days.get(day_id, before.days.get(day_id, 0)) + 1
        days.append(
            PreviewDay(
                day_id=day_id,
                day_number=number,
                stops_before=len(before.order.get(day_id, [])),
                stops_after=len(after.order.get(day_id, [])),
                minutes_before=None if mode is None else round(before.minutes.get(day_id, 0)),
                minutes_after=None if mode is None else round(after.minutes.get(day_id, 0)),
                warnings_added=[_warning(i) for i in added.values() if i.day_id == day_id],
                warnings_cleared=[_warning(i) for i in cleared.values() if i.day_id == day_id],
                route=lines.get(day_id, []),
            )
        )

    added_stops, removed_stops, moved_stops = [], [], []
    for position, (op_index, op) in enumerate(sim):
        if isinstance(op, AddStop):
            for stop_id in created.ids.get(position, []):
                if (row := after.stops.get(stop_id)) is not None:
                    added_stops.append(PreviewStop(**_point(row, op_index, None)))
        elif isinstance(op, RemoveStop) and (row := before.stops.get(op.stop_id)) is not None:
            removed_stops.append(PreviewStop(**_point(row, op_index, op.stop_id)))
        elif isinstance(op, MoveStop):
            old, new = before.stops.get(op.stop_id), after.stops.get(op.stop_id)
            if old is not None and new is not None:
                moved_stops.append(
                    PreviewMoved(
                        **_point(new, op_index, op.stop_id),
                        from_day_id=old.day_id,
                        from_position=old.position,
                        to_position=new.position,
                    )
                )
    return out.model_copy(
        update={
            "days": days,
            "added_stops": added_stops,
            "removed_stops": removed_stops,
            "moved_stops": moved_stops,
        }
    )
