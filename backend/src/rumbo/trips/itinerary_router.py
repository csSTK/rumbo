import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.db import get_session
from rumbo.common.ratelimit import RateLimiter
from rumbo.integrations.routing import Router, get_router
from rumbo.trips import itinerary_service as service
from rumbo.trips import legs, lodgings_service, stays_service
from rumbo.trips.access import TripAccess, require_trip_role
from rumbo.trips.itinerary_schemas import (
    DayCreate,
    DayOut,
    DayUpdate,
    LegOut,
    LodgingCreate,
    LodgingOut,
    LodgingUpdate,
    StayCreate,
    StayOut,
    StayUpdate,
    StopCreate,
    StopOut,
    StopUpdate,
)

router = APIRouter(prefix="/trips/{trip_id}", tags=["itinerary"])

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]
Route = Annotated[Router, Depends(get_router)]

# Recompute spends routing quota: a few calls per minute per trip (in-memory, app.state).
RECOMPUTE_RATE_LIMIT = 6
_RECOMPUTE_WINDOW_SECONDS = 60


@router.get("/days")
async def list_days(trip_id: uuid.UUID, access: AnyMember, db: Db) -> list[DayOut]:
    return await service.list_days(db, access.trip.id)


@router.post("/days", status_code=status.HTTP_201_CREATED)
async def create_day(
    trip_id: uuid.UUID, body: DayCreate, access: Editor, db: Db, routing: Route
) -> DayOut:
    return await service.create_day(db, access, routing, body)


@router.patch("/days/{day_id}")
async def update_day(
    trip_id: uuid.UUID, day_id: uuid.UUID, body: DayUpdate, access: Editor, db: Db, routing: Route
) -> DayOut:
    return await service.update_day(db, access, routing, day_id, body, join_neighbour_stay=True)


@router.delete("/days/{day_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_day(
    trip_id: uuid.UUID, day_id: uuid.UUID, access: Editor, db: Db, routing: Route
) -> Response:
    await service.delete_day(db, access, routing, day_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/days/{day_id}/stops", status_code=status.HTTP_201_CREATED)
async def create_stop(
    trip_id: uuid.UUID, day_id: uuid.UUID, body: StopCreate, access: Editor, db: Db, routing: Route
) -> StopOut:
    return await service.create_stop(db, access, routing, day_id, body)


@router.patch("/stops/{stop_id}")
async def update_stop(
    trip_id: uuid.UUID, stop_id: uuid.UUID, body: StopUpdate, access: Editor, db: Db, routing: Route
) -> StopOut:
    return await service.update_stop(db, access, routing, stop_id, body)


@router.delete("/stops/{stop_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_stop(
    trip_id: uuid.UUID, stop_id: uuid.UUID, access: Editor, db: Db, routing: Route
) -> Response:
    await service.delete_stop(db, access, routing, stop_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/stays")
async def list_stays(trip_id: uuid.UUID, access: AnyMember, db: Db) -> list[StayOut]:
    return await stays_service.list_stays(db, access.trip.id)


@router.post("/stays", status_code=status.HTTP_201_CREATED)
async def create_stay(
    trip_id: uuid.UUID, body: StayCreate, access: Editor, db: Db, routing: Route
) -> StayOut:
    return await stays_service.create_stay(db, access, routing, body, fill_stayless=True)


@router.patch("/stays/{stay_id}")
async def update_stay(
    trip_id: uuid.UUID, stay_id: uuid.UUID, body: StayUpdate, access: Editor, db: Db, routing: Route
) -> StayOut:
    return await stays_service.update_stay(db, access, routing, stay_id, body)


@router.delete("/stays/{stay_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_stay(
    trip_id: uuid.UUID,
    stay_id: uuid.UUID,
    access: Editor,
    db: Db,
    routing: Route,
    delete_days: bool = False,
) -> Response:
    await stays_service.delete_stay(db, access, routing, stay_id, delete_days=delete_days)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/lodgings")
async def list_lodgings(trip_id: uuid.UUID, access: AnyMember, db: Db) -> list[LodgingOut]:
    return await lodgings_service.list_lodgings(db, access.trip.id)


@router.post("/lodgings", status_code=status.HTTP_201_CREATED)
async def create_lodging(
    trip_id: uuid.UUID, body: LodgingCreate, access: Editor, db: Db
) -> LodgingOut:
    return await lodgings_service.create_lodging(db, access, body)


@router.patch("/lodgings/{lodging_id}")
async def update_lodging(
    trip_id: uuid.UUID, lodging_id: uuid.UUID, body: LodgingUpdate, access: Editor, db: Db
) -> LodgingOut:
    return await lodgings_service.update_lodging(db, access, lodging_id, body)


@router.delete("/lodgings/{lodging_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_lodging(
    trip_id: uuid.UUID, lodging_id: uuid.UUID, access: Editor, db: Db
) -> Response:
    await lodgings_service.delete_lodging(db, access, lodging_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/legs")
async def list_legs(trip_id: uuid.UUID, access: AnyMember, db: Db) -> list[LegOut]:
    return await legs.list_legs(db, access.trip)


@router.post("/legs/recompute", response_model=list[LegOut])
async def recompute_legs(
    request: Request, trip_id: uuid.UUID, access: Editor, db: Db, routing: Route
) -> list[LegOut]:
    """Retry legs that could not be computed (routing outage, quota). Idempotent.

    Limited per trip (429 `rate_limited` with Retry-After) and capped per call (see legs.py).
    """
    state = request.app.state
    if not hasattr(state, "recompute_limiter"):
        state.recompute_limiter = RateLimiter(RECOMPUTE_RATE_LIMIT, _RECOMPUTE_WINDOW_SECONDS)
    if not state.recompute_limiter.allow(str(access.trip.id)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many leg recomputes, try again shortly",
            headers={"Retry-After": str(_RECOMPUTE_WINDOW_SECONDS)},
        )
    return await legs.recompute_missing(db, access.trip, routing)
