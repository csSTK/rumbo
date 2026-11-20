"""Route legs between consecutive stops (also across days), recomputed by the server.

Every itinerary write follows three phases so the trip row lock is never held during a routing
call:

1. `snapshot` (under the lock, before the write) records which stop pairs are consecutive.
2. `prepare` (same transaction, after the write) soft-deletes legs whose pair is no longer
   consecutive, or that touch a stop whose place changed, and returns the pairs to route: those
   not consecutive before, plus the dirty ones. Untouched legs are not written (no version bump).
3. `compute` runs after the commit, routes each pair without any lock, then re-locks briefly to
   store the results, skipping pairs that changed in the meantime.

Trade-off: a concurrent edit between phases 2 and 3 can leave a leg missing for a moment; that is
the same "uncomputed" state as a routing failure and is repaired by the recompute endpoint.

On city trips a consecutive pair whose days belong to different stays (or a stay and no stay) is
a transfer (`Pair.transfer`): never routed, never stored, listed as `not_applicable`, so
Lisbon -> Porto is not a 300 km walk. `snapshot` and `prepare` only see routable pairs.

City trips are routed on foot (`foot` profile, leg mode `walk`, no tolls) whatever the trip's
vehicle profile. Changing the vehicle profile or switching the travel style to or from
`city_trip` drops all legs and recomputes them (see `invalidate_all`).

Routing failures (no key, quota, upstream error, unroutable) never fail the write. The pair simply
has no leg row and is reported as `uncomputed`. Other trips without a vehicle profile (e.g.
backpacking on foot or transit) get no drive legs at all (`not_applicable`): a car route would
mislead.
"""

import logging
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.routing import (
    LonLat,
    Profile,
    RoutedLeg,
    Router,
    RoutingError,
    RoutingNotConfiguredError,
    RoutingQuotaError,
)
from rumbo.pois.tolls import countries_needing_tolls
from rumbo.trips.itinerary_schemas import LegOut
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Day, Place, RouteLeg, Stop, Trip

logger = logging.getLogger(__name__)

PairKey = tuple[uuid.UUID, uuid.UUID]

# Quota protection for the recompute endpoint: at most this many ORS calls per request (the rest
# stays `uncomputed`, the client calls again), and pairs ORS reported as unroutable are not
# retried for the cooldown. The cooldown is per process and in memory (a restart or another
# worker may retry once more); it needs no schema. The key includes the coordinates, so moving a
# place makes the pair eligible again.
MAX_RECOMPUTE_PER_CALL = 10
UNROUTABLE_COOLDOWN_S = 3600.0
_MAX_COOLDOWN_ENTRIES = 5000
_unroutable_until: dict[tuple[PairKey, LonLat, LonLat], float] = {}


def _now() -> float:
    return time.monotonic()


def _cooldown_key(pair: "Pair") -> tuple[PairKey, LonLat, LonLat]:
    return (pair.key, pair.origin, pair.destination)


def _remember_unroutable(pair: "Pair") -> None:
    now = _now()
    if len(_unroutable_until) >= _MAX_COOLDOWN_ENTRIES:
        for key in [k for k, until in _unroutable_until.items() if until <= now]:
            del _unroutable_until[key]
        if len(_unroutable_until) >= _MAX_COOLDOWN_ENTRIES:
            _unroutable_until.clear()
    _unroutable_until[_cooldown_key(pair)] = now + UNROUTABLE_COOLDOWN_S


def _cooling_down(pair: "Pair") -> bool:
    until = _unroutable_until.get(_cooldown_key(pair))
    return until is not None and until > _now()


@dataclass(frozen=True)
class Pair:
    from_id: uuid.UUID
    to_id: uuid.UUID
    origin: LonLat
    destination: LonLat
    transfer: bool = False  # city trip: the days belong to different stays, never routed

    @property
    def key(self) -> PairKey:
        return (self.from_id, self.to_id)


async def consecutive_pairs(db: AsyncSession, trip_id: uuid.UUID) -> list[Pair]:
    """Consecutive live stops of the trip in itinerary order, across day boundaries."""
    city = await db.scalar(select(Trip.travel_style == "city_trip").where(Trip.id == trip_id))
    rows = await db.execute(
        select(Stop.id, Place.location, Day.stay_id)
        .join(Day, Day.id == Stop.day_id)
        .join(Place, Place.id == Stop.place_id)
        .where(Day.trip_id == trip_id, Day.deleted_at.is_(None), Stop.deleted_at.is_(None))
        .order_by(Day.position, Stop.position)
    )
    stops = [(sid, (float(loc[0]), float(loc[1])), stay) for sid, loc, stay in rows]
    return [
        Pair(a[0], b[0], a[1], b[1], transfer=bool(city) and a[2] != b[2])
        for a, b in zip(stops, stops[1:], strict=False)
    ]


async def routable_pairs(db: AsyncSession, trip_id: uuid.UUID) -> list[Pair]:
    return [p for p in await consecutive_pairs(db, trip_id) if not p.transfer]


async def snapshot(db: AsyncSession, trip_id: uuid.UUID) -> set[PairKey]:
    return {p.key for p in await routable_pairs(db, trip_id)}


async def _live_legs(db: AsyncSession, trip_id: uuid.UUID) -> dict[PairKey, RouteLeg]:
    rows = await db.scalars(
        select(RouteLeg).where(RouteLeg.trip_id == trip_id, RouteLeg.deleted_at.is_(None))
    )
    # Origin legs (a NULL stop id) are not stop-to-stop pairs; a later bead manages them.
    return {
        (leg.from_stop_id, leg.to_stop_id): leg
        for leg in rows
        if leg.from_stop_id is not None and leg.to_stop_id is not None
    }


async def prepare(
    db: AsyncSession,
    trip_id: uuid.UUID,
    before: set[PairKey],
    dirty_stops: frozenset[uuid.UUID] = frozenset(),
) -> list[Pair]:
    """Phase 2. Call after the write was flushed, before the commit."""
    await db.flush()
    pairs = await routable_pairs(db, trip_id)
    current = {p.key for p in pairs}

    def dirty(key: PairKey) -> bool:
        return key[0] in dirty_stops or key[1] in dirty_stops

    now = datetime.now(UTC)
    for key, leg in (await _live_legs(db, trip_id)).items():
        if key not in current or dirty(key):
            leg.deleted_at = now
    return [p for p in pairs if p.key not in before or dirty(p.key)]


async def invalidate_all(db: AsyncSession, trip_id: uuid.UUID) -> list[Pair]:
    """Soft-delete every live leg (the routing profile changed) and return all pairs to route.

    Call after the profile change was flushed, before the commit.
    """
    await db.flush()
    now = datetime.now(UTC)
    for leg in (await _live_legs(db, trip_id)).values():
        leg.deleted_at = now
    return await routable_pairs(db, trip_id)


async def compute(db: AsyncSession, trip: Trip, router: Router, pairs: list[Pair]) -> None:
    """Phase 3. Never raises for routing problems."""
    profile = _profile(trip)
    # Bulk writes (planner apply, poll close) must not spend the ORS quota in one request: the
    # rest stays uncomputed and is filled by the recompute endpoint.
    pairs = [p for p in pairs if not p.transfer][:MAX_RECOMPUTE_PER_CALL]
    if not pairs or profile is None:
        return
    results: list[tuple[Pair, RoutedLeg]] = []
    for pair in pairs:
        try:
            routed = await router.route(pair.origin, pair.destination, profile)
        except (RoutingNotConfiguredError, RoutingQuotaError) as exc:
            logger.warning("Leg routing stopped: %s", type(exc).__name__)
            break  # every remaining call would fail the same way
        except RoutingError as exc:
            logger.warning("Leg routing failed: %s", type(exc).__name__)
            continue
        if isinstance(routed, RoutedLeg):
            results.append((pair, routed))
            _unroutable_until.pop(_cooldown_key(pair), None)  # routable now: no stale cooldown
        else:
            _remember_unroutable(pair)
    if not results:
        return
    try:
        # A SAVEPOINT, so a failure rolls back only the store and does not expire the caller's
        # ORM objects (they are serialized after compute).
        async with db.begin_nested():
            await lock_trip(db, trip.id)
            current = {p.key: p for p in await routable_pairs(db, trip.id)}
            existing = await _live_legs(db, trip.id)
            now = datetime.now(UTC)
            for pair, routed in results:
                fresh = current.get(pair.key)
                # Skip pairs that vanished, were filled meanwhile or whose places moved.
                if fresh is None or pair.key in existing or fresh != pair:
                    continue
                db.add(
                    RouteLeg(
                        trip_id=trip.id,
                        from_stop_id=pair.from_id,
                        to_stop_id=pair.to_id,
                        mode="walk" if profile == "foot" else "drive",
                        distance_m=routed.distance_m,
                        duration_s=routed.duration_s,
                        geometry=routed.geometry,
                        toll_countries=(
                            [] if profile == "foot" else countries_needing_tolls(routed.countries)
                        ),
                        computed_at=now,
                    )
                )
    except SQLAlchemyError:
        # The write is already committed; a storing failure only leaves the legs uncomputed.
        logger.warning("Storing computed legs failed", exc_info=True)
    try:
        await db.commit()  # ends the transaction and the lock; expire_on_commit is off
    except SQLAlchemyError:
        logger.warning("Committing computed legs failed", exc_info=True)
        await db.rollback()


def routing_profile(travel_style: str, vehicle_profile: str | None) -> Profile | None:
    """City trips route on foot; other trips use their vehicle profile (None: no routing)."""
    if travel_style == "city_trip":
        return "foot"
    return vehicle_profile  # type: ignore[return-value]


def _profile(trip: Trip) -> Profile | None:
    return routing_profile(trip.travel_style, trip.vehicle_profile)


async def list_legs(db: AsyncSession, trip: Trip) -> list[LegOut]:
    pairs = await consecutive_pairs(db, trip.id)
    existing = await _live_legs(db, trip.id)
    outs: list[LegOut] = []
    for pair in pairs:
        # A transfer is never routed: a leftover leg row for it is not reported as computed.
        leg = None if pair.transfer else existing.get(pair.key)
        if leg is not None:
            outs.append(
                LegOut(
                    from_stop_id=pair.from_id,
                    to_stop_id=pair.to_id,
                    status="computed",
                    mode=leg.mode,
                    distance_m=leg.distance_m,
                    duration_s=leg.duration_s,
                    geometry=leg.geometry,
                    toll_countries=leg.toll_countries,
                    computed_at=leg.computed_at,
                    version=leg.version,
                )
            )
        else:
            routed = _profile(trip) is not None and not pair.transfer
            status = "uncomputed" if routed else "not_applicable"
            outs.append(LegOut(from_stop_id=pair.from_id, to_stop_id=pair.to_id, status=status))
    return outs


async def recompute_missing(db: AsyncSession, trip: Trip, router: Router) -> list[LegOut]:
    """Retry consecutive pairs that have no leg yet (e.g. after a routing outage).

    At most `MAX_RECOMPUTE_PER_CALL` pairs are routed per call and pairs in the unroutable
    cooldown are skipped; whatever is left shows as `uncomputed` in the response.
    """
    pairs = await consecutive_pairs(db, trip.id)
    existing = await _live_legs(db, trip.id)
    todo = [p for p in pairs if not p.transfer and p.key not in existing and not _cooling_down(p)]
    await compute(db, trip, router, todo[:MAX_RECOMPUTE_PER_CALL])
    return await list_legs(db, trip)


async def on_origin_changed(db: AsyncSession, trip: Trip) -> None:
    """Hook called when a trip's origin was set, changed or cleared (before the commit).

    No-op until the origin-leg bead (rumbo-6qv.3) recomputes the legs from/to the origin here.
    """
