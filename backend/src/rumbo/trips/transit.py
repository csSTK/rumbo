"""Public-transport plans between two stops of a city trip (Transitous / MOTIS 2).

Computed on demand, never stored. To keep the load on the community service light: the departure
is snapped down to a 5-minute slot, answers are cached in memory (15 min) by rounded
coordinates and slot, every user has a per-minute limit and the instance a 24 h cap of upstream
requests (cache hits do not count).
"""

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.errors import CodedHTTPException
from rumbo.common.ratelimit import RateLimiter
from rumbo.common.ttl_cache import TtlCache
from rumbo.config import Settings
from rumbo.integrations.routing import (
    LonLat,
    RoutingError,
    RoutingNotConfiguredError,
    RoutingQuotaError,
    TransitPlan,
    TransitRouter,
    Unroutable,
)
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day, Place, Stop
from rumbo.trips.schemas import TransitPartOut, TransitPlanOut

SLOT_SECONDS = 300
CACHE_TTL_SECONDS = 900
CACHE_MAX_ENTRIES = 2000
MAX_PAST = timedelta(days=1)
MAX_AHEAD = timedelta(days=365)
_USER_WINDOW_SECONDS = 60
_DAY_SECONDS = 86400
_DAILY_RETRY_AFTER = 3600
_COORD_DECIMALS = 3  # about 100 m

type _Key = tuple[float, float, float, float, int]


@dataclass
class TransitGuard:
    """Per-process state: answer cache, per-user limit, instance-wide daily cap."""

    cache: TtlCache[TransitPlan | Unroutable]
    user_limiter: RateLimiter
    daily: RateLimiter


def _guard(request: Request, settings: Settings) -> TransitGuard:
    state = request.app.state
    if not hasattr(state, "transit_guard"):
        state.transit_guard = TransitGuard(
            TtlCache(CACHE_TTL_SECONDS, CACHE_MAX_ENTRIES),
            RateLimiter(settings.transit_rate_limit, _USER_WINDOW_SECONDS),
            RateLimiter(settings.transit_daily_limit, _DAY_SECONDS),
        )
    guard: TransitGuard = state.transit_guard
    return guard


def _unprocessable(code: str, message: str) -> CodedHTTPException:
    return CodedHTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, code, message)


def _slot(at: datetime) -> datetime:
    ts = int(at.timestamp()) // SLOT_SECONDS * SLOT_SECONDS
    return datetime.fromtimestamp(ts, tz=at.tzinfo)


async def _coords(db: AsyncSession, trip_id: uuid.UUID, stop_id: uuid.UUID) -> LonLat:
    row = (
        await db.execute(
            select(Place.location, Place.deleted_at)
            .select_from(Stop)
            .join(Day, Day.id == Stop.day_id)
            .join(Place, Place.id == Stop.place_id)
            .where(
                Stop.id == stop_id,
                Stop.deleted_at.is_(None),
                Day.trip_id == trip_id,
                Day.deleted_at.is_(None),
            )
        )
    ).first()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Stop not found")
    location, place_deleted = row
    if place_deleted is not None or location is None:
        raise _unprocessable("stop_without_coordinates", "The stop has no place with coordinates")
    return (float(location[0]), float(location[1]))


def _out(result: TransitPlan | Unroutable, sources_url: str) -> TransitPlanOut:
    if isinstance(result, Unroutable):
        return TransitPlanOut(status="no_plan", sources_url=sources_url)
    return TransitPlanOut(
        status="ok",
        departure=result.departure,
        arrival=result.arrival,
        duration_s=result.duration_s,
        transfers=result.transfers,
        parts=[TransitPartOut.model_validate(p, from_attributes=True) for p in result.parts],
        sources_url=sources_url,
    )


async def plan(
    db: AsyncSession,
    access: TripAccess,
    router: TransitRouter,
    request: Request,
    settings: Settings,
    from_stop: uuid.UUID,
    to_stop: uuid.UUID,
    at: datetime,
) -> TransitPlanOut:
    if access.trip.travel_style != "city_trip":
        raise _unprocessable("transit_city_trip_only", "Transit plans are for city trips only")
    now = datetime.now(UTC)
    if at < now - MAX_PAST or at > now + MAX_AHEAD:
        raise _unprocessable("transit_time_out_of_range", "Time is outside the plannable window")
    if from_stop == to_stop:
        raise _unprocessable("transit_same_stop", "Pick two different stops")
    origin = await _coords(db, access.trip.id, from_stop)
    destination = await _coords(db, access.trip.id, to_stop)

    guard = _guard(request, settings)
    if not guard.user_limiter.allow(str(access.user.id)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many transit requests",
            headers={"Retry-After": str(_USER_WINDOW_SECONDS)},
        )
    slot = _slot(at)
    key: _Key = (
        round(origin[0], _COORD_DECIMALS),
        round(origin[1], _COORD_DECIMALS),
        round(destination[0], _COORD_DECIMALS),
        round(destination[1], _COORD_DECIMALS),
        int(slot.timestamp()),
    )
    result = guard.cache.get(key)
    if result is None:
        if not guard.daily.allow("all"):
            raise CodedHTTPException(
                status.HTTP_429_TOO_MANY_REQUESTS,
                "transit_daily_limit",
                "The daily limit for transit plans is reached",
                {"Retry-After": str(_DAILY_RETRY_AFTER)},
            )
        try:
            result = await router.plan(origin, destination, slot)
        except RoutingNotConfiguredError:
            raise CodedHTTPException(
                status.HTTP_503_SERVICE_UNAVAILABLE,
                "transit_not_configured",
                "Transit planning is not configured",
            ) from None
        except RoutingQuotaError as exc:
            headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after else None
            raise CodedHTTPException(
                status.HTTP_429_TOO_MANY_REQUESTS,
                "rate_limited",
                "Transit service is busy, try again later",
                headers,
            ) from None
        except RoutingError:
            raise CodedHTTPException(
                status.HTTP_502_BAD_GATEWAY,
                "transit_unavailable",
                "Transit service is unavailable",
            ) from None
        guard.cache.set(key, result)
    return _out(result, settings.transit_sources_url)
