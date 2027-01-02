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

On city trips a consecutive pair is a transfer (`Pair.transfer`, see `is_transfer`) when its days
belong to different stays (or a stay and no stay) or its stops are more than `CITY_TRANSFER_KM`
apart in a straight line: never routed, never stored, listed as `not_applicable`, so Lisbon -> Porto
is not a 300 km walk. A pair that becomes a transfer (a stop moved) loses its stored leg in
`prepare` because only routable pairs count as current.

City trips are routed on foot (`foot` profile, leg mode `walk`, no tolls) whatever the trip's
vehicle profile. Changing the vehicle profile or switching the travel style to or from
`city_trip` drops all legs and recomputes them (see `invalidate_all`).

Routing failures (no key, quota, upstream error, unroutable) never fail the write. The pair simply
has no leg row and is reported as `uncomputed`. Other trips without a vehicle profile (e.g.
backpacking on foot or transit) get no drive legs at all (`not_applicable`): a car route would
mislead.
"""

import asyncio
import logging
import time
import uuid
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from fastapi import status
from sqlalchemy import ColumnElement, and_, exists, func, not_, or_, select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from sqlalchemy.orm import aliased

from rumbo.common.db import get_sessionmaker
from rumbo.common.errors import CodedHTTPException
from rumbo.common.geo import haversine_m
from rumbo.config import get_settings
from rumbo.integrations.daily_cap import shared_cap
from rumbo.integrations.pois.base import EmissionZoneSource
from rumbo.integrations.pois.overpass import get_poi_source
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
from rumbo.pois.emission_zones import check_leg
from rumbo.pois.tolls import countries_needing_tolls
from rumbo.trips.itinerary_schemas import LegOut
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Day, Place, RouteLeg, Stop, Trip

logger = logging.getLogger(__name__)

# Stop-to-stop legs have two stop ids; an origin leg has None for the origin end:
# (None, first_stop) for origin_end='start' and (last_stop, None) for 'end'.
PairKey = tuple[uuid.UUID | None, uuid.UUID | None]

# Quota protection for the recompute endpoint: at most this many ORS calls per request (the rest
# stays `uncomputed`, the client calls again), and pairs ORS reported as unroutable are not
# retried for the cooldown. The cooldown is per process and in memory (a restart or another
# worker may retry once more); it needs no schema. The key includes the coordinates, the routing
# profile and the vehicle dimensions, so moving a place or changing the dimensions makes the pair
# eligible again.
# City trips: stops further apart than this (straight line) are a transfer, not a walk. The same
# rule is pinned by tests/trips/transfer_reference.json.
CITY_TRANSFER_KM = 20
MAX_RECOMPUTE_PER_CALL = 10
UNROUTABLE_COOLDOWN_S = 3600.0
_MAX_COOLDOWN_ENTRIES = 5000
_CooldownKey = tuple[PairKey, LonLat, LonLat, Profile | None, VehicleDimensions | None]
_unroutable_until: dict[_CooldownKey, float] = {}


def _now() -> float:
    return time.monotonic()


def _cooldown_key(
    pair: Pair, profile: Profile | None, dimensions: VehicleDimensions | None
) -> _CooldownKey:
    return (pair.key, pair.origin, pair.destination, profile, dimensions)


def _remember_unroutable(
    pair: Pair, profile: Profile | None, dimensions: VehicleDimensions | None
) -> None:
    now = _now()
    if len(_unroutable_until) >= _MAX_COOLDOWN_ENTRIES:
        for key in [k for k, until in _unroutable_until.items() if until <= now]:
            del _unroutable_until[key]
        if len(_unroutable_until) >= _MAX_COOLDOWN_ENTRIES:
            _unroutable_until.clear()
    _unroutable_until[_cooldown_key(pair, profile, dimensions)] = now + UNROUTABLE_COOLDOWN_S


def _cooling_down(pair: Pair, trip: Trip) -> bool:
    key = _cooldown_key(pair, _profile(trip), routing_dimensions(trip))
    until = _unroutable_until.get(key)
    return until is not None and until > _now()


def is_transfer(
    city: bool, a: LonLat, b: LonLat, a_stay: uuid.UUID | None, b_stay: uuid.UUID | None
) -> bool:
    """City trips only: different stays, or more than CITY_TRANSFER_KM apart in a straight line."""
    return city and (a_stay != b_stay or haversine_m(a, b) / 1000 > CITY_TRANSFER_KM)


def is_transfer_leg_clause() -> ColumnElement[bool]:
    """SQL: this RouteLeg row joins the endpoints of a city-trip transfer (different stays, or
    over CITY_TRANSFER_KM apart), which is never routed. Such a live row is a leftover from before
    the stays change; readers (sync pull, feasibility, schedule) skip it via `live_leg_clause`.
    The distance is spheroidal here, the pair rule above is spherical: they differ by < 0.5%.
    """
    from_stop, to_stop = aliased(Stop), aliased(Stop)
    from_day, to_day = aliased(Day), aliased(Day)
    from_place, to_place = aliased(Place), aliased(Place)
    return exists(
        select(1)
        .select_from(Trip)
        .where(
            Trip.id == RouteLeg.trip_id,
            Trip.travel_style == "city_trip",
            from_stop.id == RouteLeg.from_stop_id,
            to_stop.id == RouteLeg.to_stop_id,
            from_day.id == from_stop.day_id,
            to_day.id == to_stop.day_id,
            from_place.id == from_stop.place_id,
            to_place.id == to_stop.place_id,
            or_(
                from_day.stay_id.is_distinct_from(to_day.stay_id),
                func.ST_Distance(from_place.location, to_place.location) > CITY_TRANSFER_KM * 1000,
            ),
        )
        .correlate(RouteLeg)
    )


def live_leg_clause() -> ColumnElement[bool]:
    """SQL: a live RouteLeg row that is not a leftover of a transfer pair."""
    return and_(RouteLeg.deleted_at.is_(None), not_(is_transfer_leg_clause()))


async def retire_transfer_legs(db: AsyncSession, trip_id: uuid.UUID) -> bool:
    """Soft-delete live legs of transfer pairs (leftovers from before the stays change).
    Returns whether any was retired; the caller commits."""
    transfers = {p.key for p in await consecutive_pairs(db, trip_id) if p.transfer}
    if not transfers:
        return False
    now = datetime.now(UTC)
    changed = False
    for key, leg in (await _live_legs(db, trip_id)).items():
        if leg.origin_end is None and key in transfers:
            leg.deleted_at = now
            changed = True
    if changed:
        await db.flush()
    return changed


@dataclass(frozen=True)
class Pair:
    from_id: uuid.UUID | None
    to_id: uuid.UUID | None
    origin: LonLat
    destination: LonLat
    transfer: bool = False  # city trip: different stays or over 20 km apart, never routed
    origin_end: str | None = None  # 'start' / 'end' for a leg from / to the trip origin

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
        Pair(a[0], b[0], a[1], b[1], transfer=is_transfer(bool(city), a[1], b[1], a[2], b[2]))
        for a, b in zip(stops, stops[1:], strict=False)
    ]


async def routable_pairs(db: AsyncSession, trip_id: uuid.UUID) -> list[Pair]:
    return [p for p in await consecutive_pairs(db, trip_id) if not p.transfer]


async def origin_pairs(db: AsyncSession, trip: Trip) -> list[Pair]:
    """The origin -> first stop and last stop -> origin legs the trip should have.

    Only road-style trips with a vehicle profile and an origin get them; city trips and trips
    without a profile reach the first stay by booked transport. "First stop" is the first live
    stop of the itinerary (day 1 unless it is empty), "last stop" the last one.
    """
    if trip.origin_place_id is None or trip.travel_style == "city_trip":
        return []
    if _profile(trip) is None:
        return []
    origin = await db.scalar(
        select(Place.location).where(Place.id == trip.origin_place_id, Place.deleted_at.is_(None))
    )
    if origin is None:
        return []
    rows = await db.execute(
        select(Stop.id, Place.location)
        .join(Day, Day.id == Stop.day_id)
        .join(Place, Place.id == Stop.place_id)
        .where(Day.trip_id == trip.id, Day.deleted_at.is_(None), Stop.deleted_at.is_(None))
        .order_by(Day.position, Stop.position)
    )
    stops = [(sid, (float(loc[0]), float(loc[1]))) for sid, loc in rows]
    if not stops:
        return []
    home = (float(origin[0]), float(origin[1]))
    first, last = stops[0], stops[-1]
    return [
        Pair(None, first[0], home, first[1], origin_end="start"),
        Pair(last[0], None, last[1], home, origin_end="end"),
    ]


async def snapshot(db: AsyncSession, trip_id: uuid.UUID) -> set[PairKey]:
    return {p.key for p in await routable_pairs(db, trip_id)}


async def _live_legs(db: AsyncSession, trip_id: uuid.UUID) -> dict[PairKey, RouteLeg]:
    rows = await db.scalars(
        select(RouteLeg).where(RouteLeg.trip_id == trip_id, RouteLeg.deleted_at.is_(None))
    )
    return {(leg.from_stop_id, leg.to_stop_id): leg for leg in rows}


async def _sync_origin_legs(
    db: AsyncSession,
    trip: Trip,
    live: dict[PairKey, RouteLeg],
    dirty_stops: frozenset[uuid.UUID] = frozenset(),
    drop_all: bool = False,
) -> list[Pair]:
    """Soft-delete origin legs that no longer match and return the origin pairs to route."""
    wanted = await origin_pairs(db, trip)
    keys = {p.key for p in wanted}
    now = datetime.now(UTC)
    for key, leg in live.items():
        if leg.origin_end is None:
            continue
        stop = key[0] if key[0] is not None else key[1]
        if drop_all or key not in keys or stop in dirty_stops:
            leg.deleted_at = now
    live_after = {k for k, leg in live.items() if leg.deleted_at is None}
    return [p for p in wanted if p.key not in live_after]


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
    live = await _live_legs(db, trip_id)
    for key, leg in live.items():
        if leg.origin_end is None and (key not in current or dirty(key)):
            leg.deleted_at = now
    todo = [p for p in pairs if p.key not in before or dirty(p.key)]
    trip = await db.get(Trip, trip_id)
    if trip is not None:
        # Origin legs follow the first and last stop; the ones still missing are retried here
        # unless ORS reported them unroutable recently.
        todo += [
            p
            for p in await _sync_origin_legs(db, trip, live, dirty_stops)
            if not _cooling_down(p, trip)
        ]
    return todo


async def new_pairs_to_route(
    db: AsyncSession, trip_id: uuid.UUID, before: set[PairKey]
) -> list[Pair]:
    """Pairs a bulk write (planner apply, poll close, chat confirm) should route after its commit.

    The new consecutive pairs plus the origin legs still missing; call it after the write was
    flushed (`prepare` already retired stale legs) and before the commit. `compute` keeps its
    per-call cap, the rest is filled by the recompute endpoint.
    """
    await db.flush()
    pairs = [p for p in await consecutive_pairs(db, trip_id) if p.key not in before]
    trip = await db.get(Trip, trip_id)
    if trip is not None:
        live = await _live_legs(db, trip_id)
        pairs += [p for p in await origin_pairs(db, trip) if p.key not in live]
    return pairs


async def invalidate_all(db: AsyncSession, trip_id: uuid.UUID) -> list[Pair]:
    """Soft-delete every live leg (the routing profile changed) and return all pairs to route.

    Call after the profile change was flushed, before the commit.
    """
    await db.flush()
    now = datetime.now(UTC)
    for leg in (await _live_legs(db, trip_id)).values():
        leg.deleted_at = now
    pairs = await routable_pairs(db, trip_id)
    trip = await db.get(Trip, trip_id)
    if trip is not None:
        pairs += await origin_pairs(db, trip)
        # A profile, style or dimension change is an explicit retry: forget the cooldowns.
        profile, dimensions = _profile(trip), routing_dimensions(trip)
        for p in pairs:
            _unroutable_until.pop(_cooldown_key(p, profile, dimensions), None)
    return pairs


@dataclass(frozen=True)
class ComputeOutcome:
    """What a compute call did. provider_failed: a provider RoutingError (not quota, not
    unconfigured) hit a pair; routed: pairs that came back with a route."""

    provider_failed: bool = False
    routed: int = 0


@dataclass(frozen=True)
class ZoneCheck:
    """Where `compute` looks up low-emission zones for driving legs (a snapshot on the leg)."""

    session_maker: async_sessionmaker[AsyncSession]
    source: EmissionZoneSource


def default_zone_check() -> ZoneCheck | None:
    """The zone check `compute` uses when its caller passes none: the app's session maker and
    the Overpass source built like the `get_poi_source` dependency. None when it cannot be built
    (e.g. no database URL), which leaves the snapshot NULL."""
    try:
        return ZoneCheck(get_sessionmaker(), get_poi_source(get_settings()))
    except Exception as exc:  # never fail routing over the zone check
        logger.warning("Low-emission zone check unavailable: %s", type(exc).__name__)
        return None


# Resolved per `compute` call; tests replace it (tests/conftest.py keeps the suite offline).
_zone_check_factory: Callable[[], ZoneCheck | None] = default_zone_check


# One time budget per `compute` / `refresh_unchecked_zones` call, shared by all its legs, so
# the (sequential, up to 40 cells per leg) Overpass lookups never hold a request for minutes.
# Legs the budget does not reach keep a NULL snapshot, which `refresh_unchecked_zones` fills.
ZONE_BUDGET_S = 25.0


async def _zone_snapshot(
    zones: ZoneCheck, geometry: list[LonLat] | None, deadline: float
) -> list[dict[str, Any]] | None:
    """The zones a leg line crosses as JSON objects, [] for none, None when unknown or failed.

    Never raises; logs the error type only (no geometry).
    """
    remaining = deadline - asyncio.get_running_loop().time()
    if not geometry or remaining <= 0:
        return None
    try:
        async with asyncio.timeout(remaining):
            hits = await check_leg(zones.session_maker, zones.source, geometry)
    except TimeoutError:
        logger.warning("Low-emission zone check ran out of its time budget")
        return None
    except Exception as exc:  # the zone check must never fail or block routing
        logger.warning("Low-emission zone check failed: %s", type(exc).__name__)
        return None
    if hits is None:
        return None
    return [
        {"osm_ref": h.osm_ref, "name": h.name, "country_code": h.country_code, "website": h.website}
        for h in hits
    ]


async def refresh_unchecked_zones(
    session_maker: async_sessionmaker[AsyncSession],
    source: EmissionZoneSource,
    trip_id: uuid.UUID,
    limit: int,
) -> int:
    """Check up to `limit` live driving legs of the trip whose zone snapshot is still NULL.

    Each result is stored with a version bump so sync pulls it; an unknown result (failed fetch)
    leaves the leg NULL. The source is called outside any store transaction. Returns how many
    legs got a snapshot.
    """
    if limit <= 0:
        return 0
    async with session_maker() as session:
        candidates = (
            await session.execute(
                select(RouteLeg.id, RouteLeg.geometry)
                .where(
                    RouteLeg.trip_id == trip_id,
                    live_leg_clause(),
                    RouteLeg.mode == "drive",
                    RouteLeg.low_emission_zones.is_(None),
                    RouteLeg.geometry.is_not(None),
                )
                .order_by(RouteLeg.created_at, RouteLeg.id)
                .limit(limit)
            )
        ).all()
    zones = ZoneCheck(session_maker, source)
    deadline = asyncio.get_running_loop().time() + ZONE_BUDGET_S
    stored = 0
    for leg_id, geometry in candidates:
        snapshot = await _zone_snapshot(zones, geometry, deadline)
        if snapshot is None:
            continue
        try:
            async with session_maker() as session, session.begin():
                leg = await session.scalar(
                    select(RouteLeg).where(RouteLeg.id == leg_id).with_for_update()
                )
                if leg is None or leg.deleted_at is not None or leg.low_emission_zones is not None:
                    continue
                leg.low_emission_zones = snapshot  # the before_update hook bumps the version
                stored += 1
        except SQLAlchemyError:
            logger.warning("Storing the zone snapshot failed", exc_info=True)
    return stored


async def compute(
    db: AsyncSession,
    trip: Trip,
    router: Router,
    pairs: list[Pair],
    zones: ZoneCheck | None = None,
    user_id: uuid.UUID | None = None,
) -> ComputeOutcome:
    """Phase 3. Never raises for routing problems; the outcome tells callers that care.

    Driving legs get their low-emission zone snapshot before they are stored (the zone lookup
    runs outside the store transaction and never fails the routing). `zones` defaults to
    `default_zone_check()`; when none is available the snapshot stays NULL and
    `refresh_unchecked_zones` fills it later.

    `user_id` is the user whose write caused the routing: each ORS call counts against that
    user's `ROUTING_USER_DAILY_LIMIT` (sliding 24 h, per process); above it the remaining pairs
    stay uncomputed and the write is unaffected. Callers without a user (system jobs) pass none.
    """
    profile = _profile(trip)
    dimensions = routing_dimensions(trip)
    # Bulk writes (planner apply, poll close) must not spend the ORS quota in one request: the
    # rest stays uncomputed and is filled by the recompute endpoint.
    # Pairs in the unroutable cooldown are dropped first so they take no slot of the cap.
    pairs = [p for p in pairs if not p.transfer and not _cooling_down(p, trip)][
        :MAX_RECOMPUTE_PER_CALL
    ]
    if not pairs or profile is None:
        return ComputeOutcome()
    if zones is None and profile != "foot":
        zones = _zone_check_factory()
    zone_deadline = asyncio.get_running_loop().time() + ZONE_BUDGET_S
    provider_failed = False
    results: list[tuple[Pair, RoutedLeg]] = []
    snapshots: dict[PairKey, list[dict[str, Any]] | None] = {}
    user_cap = (
        shared_cap(f"ors-route-user:{user_id}", get_settings().routing_user_daily_limit)
        if user_id is not None
        else None
    )
    for pair in pairs:
        if user_cap is not None and not user_cap.take():
            logger.warning("Leg routing stopped: per-user daily limit reached")
            break  # this user's remaining legs stay uncomputed; other users are unaffected
        try:
            routed = await router.route(
                pair.origin, pair.destination, profile, dimensions=dimensions
            )
        except (RoutingNotConfiguredError, RoutingQuotaError) as exc:
            logger.warning("Leg routing stopped: %s", type(exc).__name__)
            provider_failed = False  # quota / not configured keep their own behaviour
            break  # every remaining call would fail the same way
        except RoutingError as exc:
            logger.warning("Leg routing failed: %s", type(exc).__name__)
            provider_failed = True
            continue
        if isinstance(routed, RoutedLeg):
            results.append((pair, routed))
            if zones is not None and profile != "foot":
                snapshots[pair.key] = await _zone_snapshot(zones, routed.geometry, zone_deadline)
            _unroutable_until.pop(
                _cooldown_key(pair, profile, dimensions), None
            )  # routable now: no stale cooldown
        else:
            _remember_unroutable(pair, profile, dimensions)
    outcome = ComputeOutcome(provider_failed=provider_failed, routed=len(results))
    if not results:
        return outcome
    try:
        # A SAVEPOINT, so a failure rolls back only the store and does not expire the caller's
        # ORM objects (they are serialized after compute).
        async with db.begin_nested():
            await lock_trip(db, trip.id)
            # The trip may have changed vehicle, style or size while routing ran (and its
            # invalidation found nothing to drop): store nothing routed for stale settings.
            fresh_trip = (
                await db.execute(
                    select(
                        Trip.travel_style,
                        Trip.vehicle_profile,
                        Trip.vehicle_height_m,
                        Trip.vehicle_width_m,
                        Trip.vehicle_length_m,
                        Trip.vehicle_weight_t,
                    ).where(Trip.id == trip.id)
                )
            ).one_or_none()
            if (
                fresh_trip is None
                or routing_profile(fresh_trip.travel_style, fresh_trip.vehicle_profile) != profile
                or vehicle_dimensions(
                    fresh_trip.travel_style, fresh_trip.vehicle_profile, fresh_trip
                )
                != dimensions
            ):
                results = []  # nothing is stored; the pairs stay uncomputed
            current = {p.key: p for p in await routable_pairs(db, trip.id)}
            current.update({p.key: p for p in await origin_pairs(db, trip)})
            existing = await _live_legs(db, trip.id)
            now = datetime.now(UTC)
            for pair, routed in results:
                fresh = current.get(pair.key)
                # Skip pairs that vanished, were filled meanwhile or whose places moved.
                if fresh is None or pair.key in existing or fresh != pair:
                    continue
                if pair.origin_end is not None:
                    # At most one live origin leg per end: retire a stale one before storing.
                    for old in existing.values():
                        if old.origin_end == pair.origin_end and old.deleted_at is None:
                            old.deleted_at = now
                db.add(
                    RouteLeg(
                        trip_id=trip.id,
                        from_stop_id=pair.from_id,
                        to_stop_id=pair.to_id,
                        origin_end=pair.origin_end,
                        mode="walk" if profile == "foot" else "drive",
                        distance_m=routed.distance_m,
                        duration_s=routed.duration_s,
                        geometry=routed.geometry,
                        toll_countries=(
                            [] if profile == "foot" else countries_needing_tolls(routed.countries)
                        ),
                        # Walking legs have no surface or ferry data worth showing.
                        unpaved_m=None if profile == "foot" else routed.unpaved_m,
                        has_ferry=None if profile == "foot" else routed.has_ferry,
                        low_emission_zones=snapshots.get(pair.key),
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
    return outcome


def routing_profile(travel_style: str, vehicle_profile: str | None) -> Profile | None:
    """City trips route on foot; other trips use their vehicle profile (None: no routing)."""
    if travel_style == "city_trip":
        return "foot"
    return vehicle_profile  # type: ignore[return-value]


def routing_dimensions(trip: Trip) -> VehicleDimensions | None:
    """The trip's camper dimensions for routing; None unless it is a camper on a non-city trip
    (other profiles ignore dimensions) or when no dimension is set."""
    return vehicle_dimensions(trip.travel_style, trip.vehicle_profile, trip)


def vehicle_dimensions(
    travel_style: str, vehicle_profile: str | None, source: Any
) -> VehicleDimensions | None:
    if travel_style == "city_trip" or vehicle_profile != "camper":
        return None
    values = [
        None if (v := getattr(source, name, None)) is None else float(v)
        for name in ("vehicle_height_m", "vehicle_width_m", "vehicle_length_m", "vehicle_weight_t")
    ]
    if all(v is None for v in values):
        return None
    return VehicleDimensions(*values)


def _profile(trip: Trip) -> Profile | None:
    return routing_profile(trip.travel_style, trip.vehicle_profile)


def _leg_out(pair: Pair, leg: RouteLeg | None, applicable: bool) -> LegOut:
    if leg is None:
        return LegOut(
            from_stop_id=pair.from_id,
            to_stop_id=pair.to_id,
            origin_end=pair.origin_end,
            status="uncomputed" if applicable else "not_applicable",
        )
    return LegOut(
        from_stop_id=pair.from_id,
        to_stop_id=pair.to_id,
        origin_end=pair.origin_end,
        status="computed",
        mode=leg.mode,
        distance_m=leg.distance_m,
        duration_s=leg.duration_s,
        geometry=leg.geometry,
        toll_countries=leg.toll_countries,
        unpaved_m=leg.unpaved_m,
        has_ferry=leg.has_ferry,
        computed_at=leg.computed_at,
        version=leg.version,
    )


async def list_legs(db: AsyncSession, trip: Trip) -> list[LegOut]:
    pairs = await consecutive_pairs(db, trip.id)
    existing = await _live_legs(db, trip.id)
    applicable = _profile(trip) is not None
    outs = [
        # A transfer is never routed: a leftover leg row for it is not reported as computed.
        _leg_out(p, None if p.transfer else existing.get(p.key), applicable and not p.transfer)
        for p in pairs
    ]
    # Origin legs come after the stop legs (start first); only when the trip should have them.
    outs += [_leg_out(p, existing.get(p.key), True) for p in await origin_pairs(db, trip)]
    return outs


async def recompute_missing(
    db: AsyncSession, trip: Trip, router: Router, user_id: uuid.UUID | None = None
) -> list[LegOut]:
    """Retry consecutive pairs that have no leg yet (e.g. after a routing outage).

    At most `MAX_RECOMPUTE_PER_CALL` pairs are routed per call and pairs in the unroutable
    cooldown are skipped; whatever is left shows as `uncomputed` in the response.
    """
    if await retire_transfer_legs(db, trip.id):
        await db.commit()
    pairs = await consecutive_pairs(db, trip.id)
    existing = await _live_legs(db, trip.id)
    pairs += await origin_pairs(db, trip)
    todo = [
        p for p in pairs if not p.transfer and p.key not in existing and not _cooling_down(p, trip)
    ]
    outcome = await compute(db, trip, router, todo[:MAX_RECOMPUTE_PER_CALL], user_id=user_id)
    if outcome.provider_failed and outcome.routed == 0:
        # Nothing was routed: tell the client the provider is down.
        raise CodedHTTPException(
            status.HTTP_502_BAD_GATEWAY, "routing_unavailable", "Routing is unavailable right now"
        )
    return await list_legs(db, trip)


async def on_origin_changed(db: AsyncSession, trip: Trip) -> list[Pair]:
    """Called when a trip's origin was set, changed or cleared (after the attribute change,
    before the commit). Soft-deletes the old origin legs (their geometry belongs to the old
    origin) and returns the origin pairs to route after the commit (none when cleared).
    """
    await db.flush()
    return await _sync_origin_legs(db, trip, await _live_legs(db, trip.id), drop_all=True)


async def on_place_moved(db: AsyncSession, place_id: uuid.UUID) -> list[tuple[Trip, list[Pair]]]:
    """Called when a place's coordinates were edited (after the change, before the commit).

    Every live trip using the place as its origin drops both origin legs (their geometry and
    drive time belong to the old position) and gets the origin pairs to route after the commit.
    """
    await db.flush()
    trips = await db.scalars(
        select(Trip).where(Trip.origin_place_id == place_id, Trip.deleted_at.is_(None))
    )
    return [(trip, await on_origin_changed(db, trip)) for trip in trips]
