"""Overnight suggestions for a too-long drive day: where to cut it and places to sleep there.

Read-only for the itinerary: it only upserts the shared place cache (like the POI search). Cut
maths lives in `planner/overnight.py`; places come from `pois.service.find_pois` (shared 24 h cache,
same `PoiSource`, no direct Overpass calls)."""

import logging
import uuid
from collections.abc import Callable
from dataclasses import dataclass

from fastapi import HTTPException, Request, status
from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.errors import CodedHTTPException
from rumbo.common.geo import haversine_m
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings
from rumbo.integrations.daily_cap import DAILY_RETRY_AFTER
from rumbo.integrations.pois import (
    LonLat,
    PoiCategory,
    PoiDailyLimitError,
    PoiError,
    PoiRateLimitedError,
    PoiResult,
    PoiSource,
)
from rumbo.planner.overnight import (
    DriveLeg,
    OvernightCut,
    OvernightRouteError,
    StopArrival,
    assign_stops,
    plan_cuts,
)
from rumbo.planner.schemas import (
    OvernightCandidateOut,
    OvernightNightOut,
    OvernightSuggestionsOut,
)
from rumbo.pois.hints import day_stops
from rumbo.pois.schemas import PlaceOut, PoiOut
from rumbo.pois.service import PoiCache, find_pois
from rumbo.trips.access import TripAccess
from rumbo.trips.legs import live_leg_clause
from rumbo.trips.models import Day, RouteLeg

logger = logging.getLogger(__name__)

MAX_NIGHTS = 5
NEAR_RADIUS_M = 10_000
FAR_RADIUS_M = 25_000
MIN_RESULTS = 3  # fewer named results than this at 10 km triggers the 25 km search
PER_NIGHT = 3
CHARGER_RADIUS_M = 1_000
_WINDOW_SECONDS = 60

# Categories searched per vehicle, in the order that breaks ties between equally distant places.
CAMPER_CATEGORIES = [PoiCategory.OVERNIGHT_PARKING, PoiCategory.CAMPSITE]
CAR_CATEGORIES = [
    PoiCategory.HOTEL,
    PoiCategory.HOSTEL,
    PoiCategory.GUEST_HOUSE,
    PoiCategory.CAMPSITE,
]
# Worst case of one request, in provider searches (find_pois searches each category on its own):
# per night the 10 km search, the 25 km repeat and one charging search (EV).
MAX_PROVIDER_CALLS_PER_REQUEST = MAX_NIGHTS * (
    2 * max(len(CAMPER_CATEGORIES), len(CAR_CATEGORIES)) + 1
)
_SERVICE_FLAGS = ("water", "dump_grey", "dump_black", "power", "toilets", "showers")


def _coded(status_code: int, code: str, message: str) -> CodedHTTPException:
    return CodedHTTPException(status_code, code, message)


def _unprocessable(code: str, message: str) -> CodedHTTPException:
    return _coded(status.HTTP_422_UNPROCESSABLE_CONTENT, code, message)


def provider_failure(exc: PoiError) -> HTTPException:
    """Same mapping as the POI routes: a provider limit is 429 (with Retry-After), else 502."""
    if isinstance(exc, PoiDailyLimitError):
        return CodedHTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "poi_daily_limit",
            "The daily place-search limit of this server is reached",
            {"Retry-After": str(DAILY_RETRY_AFTER)},
        )
    if isinstance(exc, PoiRateLimitedError):
        headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after is not None else None
        return HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS, "POI provider is busy, try again shortly", headers
        )
    return HTTPException(status.HTTP_502_BAD_GATEWAY, "POI search failed")


def _too_many() -> CodedHTTPException:
    # Both limits use a 60 s sliding window, so a minute is the longest wait.
    return CodedHTTPException(
        status.HTTP_429_TOO_MANY_REQUESTS,
        "rate_limited",
        "Too many overnight searches, try again later",
        {"Retry-After": str(_WINDOW_SECONDS)},
    )


def _search_limiter(request: Request, settings: Settings) -> RateLimiter:
    """Per-user budget of uncached provider searches per minute."""
    state = request.app.state
    if not hasattr(state, "overnight_search_limiter"):
        if settings.overnight_provider_search_limit < MAX_PROVIDER_CALLS_PER_REQUEST:
            logger.warning(
                "OVERNIGHT_PROVIDER_SEARCH_LIMIT=%d is below the %d searches one worst-case "
                "overnight request needs; such requests answer 429 until the cache is warm",
                settings.overnight_provider_search_limit,
                MAX_PROVIDER_CALLS_PER_REQUEST,
            )
        state.overnight_search_limiter = RateLimiter(
            settings.overnight_provider_search_limit, _WINDOW_SECONDS
        )
    limiter: RateLimiter = state.overnight_search_limiter
    return limiter


def _limiter(request: Request, settings: Settings) -> RateLimiter:
    state = request.app.state
    if not hasattr(state, "overnight_limiter"):
        state.overnight_limiter = RateLimiter(
            settings.overnight_suggestions_rate_limit, _WINDOW_SECONDS
        )
    limiter: RateLimiter = state.overnight_limiter
    return limiter


@dataclass(frozen=True)
class _Candidate:
    poi: PoiOut
    distance_m: int
    has_charger: bool


def _services_count(poi: PoiOut) -> int:
    if poi.services is None:
        return 0
    return sum(1 for name in _SERVICE_FLAGS if getattr(poi.services, name) is True)


async def _find(
    db: AsyncSession,
    source: PoiSource,
    cache: PoiCache,
    point: LonLat,
    radius_m: int,
    categories: list[PoiCategory],
    charge: Callable[[], None],
) -> list[PoiOut]:
    async def search(src: PoiSource, cats: list[PoiCategory], limit: int) -> list[PoiResult]:
        charge()  # only cache misses reach here, so only real provider calls are charged
        return await src.search_around(point, radius_m, cats, limit)

    # The key matches /places/nearby (point rounded to ~1 km), so both share cache entries.
    return await find_pois(
        db,
        source,
        cache,
        categories,
        cache_key=("around", point, radius_m),
        search=search,
        named_only=True,
    )


async def _candidates(
    db: AsyncSession,
    source: PoiSource,
    cache: PoiCache,
    cut: LonLat,
    categories: list[PoiCategory],
    charge: Callable[[], None],
    *,
    ev: bool,
) -> list[OvernightCandidateOut]:
    point: LonLat = (round(cut[0], 2), round(cut[1], 2))
    radius = NEAR_RADIUS_M
    found = await _find(db, source, cache, point, radius, categories, charge)
    if len(found) < MIN_RESULTS:
        radius = FAR_RADIUS_M
        found = await _find(db, source, cache, point, radius, categories, charge)
    chargers: list[PoiOut] = []
    if ev and found:
        chargers = await _find(
            db, source, cache, point, radius + CHARGER_RADIUS_M, [PoiCategory.CHARGING], charge
        )
    order = {c.value: i for i, c in enumerate(categories)}
    ranked = [
        _Candidate(
            p,
            round(haversine_m(cut, (p.longitude, p.latitude))),
            any(
                haversine_m((p.longitude, p.latitude), (c.longitude, c.latitude))
                <= CHARGER_RADIUS_M
                for c in chargers
            ),
        )
        for p in found
    ]
    camper = PoiCategory.OVERNIGHT_PARKING in categories
    ranked.sort(
        key=lambda c: (
            not c.has_charger,
            c.distance_m,
            -_services_count(c.poi) if camper else order.get(c.poi.category or "", len(order)),
        )
    )
    return [
        OvernightCandidateOut(
            place=PlaceOut.model_validate(c.poi.model_dump(include=set(PlaceOut.model_fields))),
            category=c.poi.category or "",
            distance_m=c.distance_m,
            services=c.poi.services,
            has_charger_nearby=c.has_charger,
        )
        for c in ranked[:PER_NIGHT]
    ]


async def _day_legs(
    db: AsyncSession, trip_id: uuid.UUID, stop_ids: list[uuid.UUID]
) -> list[RouteLeg]:
    """The live driving legs `check_drive_time` counts for this day: a leg belongs to the day of
    its end stop (the origin 'back' leg, which has none, to its start stop's day)."""
    rows = await db.scalars(
        select(RouteLeg).where(
            RouteLeg.trip_id == trip_id,
            live_leg_clause(),
            RouteLeg.mode == "drive",
            or_(
                RouteLeg.to_stop_id.in_(stop_ids),
                (RouteLeg.to_stop_id.is_(None)) & RouteLeg.from_stop_id.in_(stop_ids),
            ),
        )
    )
    index = {sid: i for i, sid in enumerate(stop_ids)}
    return sorted(
        rows,
        key=lambda lg: index[lg.to_stop_id] if lg.to_stop_id is not None else len(stop_ids),
    )


async def overnight_suggestions(
    db: AsyncSession,
    access: TripAccess,
    source: PoiSource,
    cache: PoiCache,
    request: Request,
    settings: Settings,
    day: Day,
) -> OvernightSuggestionsOut:
    trip = access.trip
    if trip.travel_style != "road_trip":
        raise _unprocessable("not_road_trip", "Overnight suggestions are for road trips")
    stops = await day_stops(db, day.id)
    # A 0 s leg adds no time and holds no cut; it is left out of the plan.
    legs = [
        lg for lg in await _day_legs(db, trip.id, [s.id for s, _ in stops]) if lg.duration_s > 0
    ]
    try:
        plan = plan_cuts(
            [
                DriveLeg(
                    [(float(x), float(y)) for x, y in lg.geometry] if lg.geometry else None,
                    lg.duration_s / 60,
                )
                for lg in legs
            ],
            trip.max_drive_minutes_per_day,
        )
    except OvernightRouteError:
        raise _unprocessable("no_route", "A driving leg has no route yet") from None
    if not plan.cuts:
        raise _unprocessable("within_limit", "This day is within the daily driving limit")
    if len(plan.cuts) > MAX_NIGHTS:
        raise _unprocessable("too_many_nights", "This drive would need too many nights")

    user_key = str(access.user.id)
    if not _limiter(request, settings).allow(user_key):
        raise _too_many()
    search_limiter = _search_limiter(request, settings)

    def charge() -> None:
        if not search_limiter.allow(user_key):
            raise _too_many()

    arrivals: list[StopArrival] = []
    durations: dict[uuid.UUID, float] = {}
    for lg in legs:
        if lg.to_stop_id is not None:
            durations[lg.to_stop_id] = durations.get(lg.to_stop_id, 0.0) + lg.duration_s / 60
    elapsed = 0.0
    for stop, _ in stops:
        elapsed += durations.get(stop.id, 0.0)
        arrivals.append(StopArrival(str(stop.id), elapsed))
    parts = assign_stops(arrivals, plan.cuts)
    by_part: list[list[uuid.UUID]] = [[] for _ in plan.part_minutes]
    for (stop, _), part in zip(stops, parts, strict=True):
        by_part[part].append(stop.id)

    categories = CAMPER_CATEGORIES if trip.vehicle_profile == "camper" else CAR_CATEGORIES
    nights: list[OvernightNightOut] = []
    try:
        # A savepoint so a failed search never leaves partial place writes behind. A request that
        # runs out of budget halfway answers 429 and writes no places, but the answers already
        # fetched (and charged) stay in the cache unless full (50 results), so a retry mostly
        # needs only the missing searches.
        async with db.begin_nested():
            for cut in plan.cuts:
                nights.append(
                    await _night(
                        db,
                        source,
                        cache,
                        cut,
                        plan.part_minutes,
                        by_part,
                        categories,
                        charge,
                        ev=trip.vehicle_profile == "ev",
                    )
                )
    except PoiError as exc:
        raise provider_failure(exc) from None
    await db.commit()
    return OvernightSuggestionsOut(
        travel_style=trip.travel_style,
        limit_minutes=plan.limit_minutes,
        total_minutes=round(plan.total_minutes),
        nights=nights,
        last_part_minutes=round(plan.part_minutes[-1]),
        last_part_stop_ids=by_part[-1],
    )


async def _night(
    db: AsyncSession,
    source: PoiSource,
    cache: PoiCache,
    cut: OvernightCut,
    part_minutes: list[float],
    by_part: list[list[uuid.UUID]],
    categories: list[PoiCategory],
    charge: Callable[[], None],
    *,
    ev: bool,
) -> OvernightNightOut:
    return OvernightNightOut(
        index=cut.index,
        longitude=cut.point[0],
        latitude=cut.point[1],
        drive_minutes=round(part_minutes[cut.index - 1]),
        stop_ids=by_part[cut.index - 1],
        candidates=await _candidates(db, source, cache, cut.point, categories, charge, ev=ev),
    )
