"""Travel-time matrix between the stops of one day (and an optional start place).

Feeds the stop-order optimisation. Computed on demand through the routing adapter, never stored;
the client sends ids only, coordinates come from the stored places.
"""

import uuid

from fastapi import HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.errors import CodedHTTPException
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings
from rumbo.integrations.daily_cap import DAILY_RETRY_AFTER
from rumbo.integrations.routing import (
    MAX_MATRIX_POINTS,
    LonLat,
    MatrixRouter,
    RoutingDailyLimitError,
    RoutingError,
    RoutingNotConfiguredError,
    RoutingQuotaError,
)
from rumbo.trips.access import TripAccess
from rumbo.trips.legs import routing_profile
from rumbo.trips.models import Day, Lodging, Place, Stay, Stop
from rumbo.trips.schemas import TravelMatrixIn, TravelMatrixOut

_WINDOW_SECONDS = 3600


def _limiter(request: Request, settings: Settings) -> RateLimiter:
    state = request.app.state
    if not hasattr(state, "matrix_limiter"):
        state.matrix_limiter = RateLimiter(settings.routing_matrix_rate_limit, _WINDOW_SECONDS)
    limiter: RateLimiter = state.matrix_limiter
    return limiter


def _unprocessable(code: str, message: str) -> CodedHTTPException:
    return CodedHTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, code, message)


def _lonlat(location: tuple[float, float]) -> LonLat:
    return (float(location[0]), float(location[1]))


async def _stop_points(
    db: AsyncSession, trip_id: uuid.UUID, day_id: uuid.UUID, stop_ids: list[uuid.UUID]
) -> list[LonLat]:
    day = await db.scalar(
        select(Day.id).where(Day.id == day_id, Day.trip_id == trip_id, Day.deleted_at.is_(None))
    )
    if day is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")
    rows = (
        await db.execute(
            select(Stop.id, Place.location)
            .join(Place, Place.id == Stop.place_id)
            .where(Stop.id.in_(stop_ids), Stop.day_id == day_id, Stop.deleted_at.is_(None))
        )
    ).all()
    found = {row[0]: row[1] for row in rows}
    if len(found) != len(stop_ids):
        raise _unprocessable("matrix_invalid_stops", "Stops must be live stops of this day")
    return [_lonlat(found[stop_id]) for stop_id in stop_ids]


async def _start_point(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> LonLat:
    allowed = (
        select(Lodging.place_id)
        .where(
            Lodging.trip_id == trip_id,
            Lodging.place_id == place_id,
            Lodging.deleted_at.is_(None),
        )
        .union_all(
            select(Stay.place_id).where(
                Stay.trip_id == trip_id,
                Stay.place_id == place_id,
                Stay.deleted_at.is_(None),
            )
        )
        .limit(1)
    )
    location = None
    if await db.scalar(allowed) is not None:
        location = await db.scalar(select(Place.location).where(Place.id == place_id))
    if location is None:
        raise _unprocessable("matrix_invalid_start", "The start place does not belong to the trip")
    return _lonlat(location)


async def travel_matrix(
    db: AsyncSession,
    access: TripAccess,
    router: MatrixRouter,
    request: Request,
    settings: Settings,
    day_id: uuid.UUID,
    body: TravelMatrixIn,
) -> TravelMatrixOut:
    trip = access.trip
    point_count = len(body.stop_ids) + (1 if body.start_place_id else 0)
    if point_count > MAX_MATRIX_POINTS:
        raise _unprocessable("matrix_too_many_points", "Too many stops for one matrix")
    profile = routing_profile(trip.travel_style, trip.vehicle_profile)
    if profile is None:
        raise CodedHTTPException(
            status.HTTP_409_CONFLICT,
            "routing_not_applicable",
            "This trip has no routing profile",
        )
    points = await _stop_points(db, trip.id, day_id, body.stop_ids)
    point_ids = list(body.stop_ids)
    if body.start_place_id is not None:
        if body.start_place_id == trip.origin_place_id:
            location = await db.scalar(
                select(Place.location).where(Place.id == trip.origin_place_id)
            )
            if location is None:
                raise _unprocessable("matrix_invalid_start", "The start place has no coordinates")
            start = _lonlat(location)
        else:
            start = await _start_point(db, trip.id, body.start_place_id)
        points.insert(0, start)
        point_ids.insert(0, body.start_place_id)

    if not _limiter(request, settings).allow(str(access.user.id)):
        raise CodedHTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "rate_limited",
            "Too many travel-time requests, try again later",
            {"Retry-After": str(_WINDOW_SECONDS)},
        )
    try:
        durations = await router.matrix(points, profile)
    except RoutingNotConfiguredError:
        raise CodedHTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "routing_unavailable",
            "Routing is not configured",
        ) from None
    except RoutingDailyLimitError:
        raise CodedHTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "routing_daily_limit",
            "The daily routing limit of this server is reached",
            {"Retry-After": str(DAILY_RETRY_AFTER)},
        ) from None
    except RoutingQuotaError as exc:
        headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after else None
        raise CodedHTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "rate_limited",
            "Routing service is busy, try again later",
            headers,
        ) from None
    except RoutingError:
        raise CodedHTTPException(
            status.HTTP_502_BAD_GATEWAY, "routing_failed", "Routing service is unavailable"
        ) from None
    return TravelMatrixOut(profile=profile, point_ids=point_ids, durations_s=durations)
