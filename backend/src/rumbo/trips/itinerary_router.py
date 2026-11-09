import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.db import get_session
from rumbo.integrations.routing import Router, get_router
from rumbo.trips import itinerary_service as service
from rumbo.trips import legs
from rumbo.trips.access import TripAccess, require_trip_role
from rumbo.trips.itinerary_schemas import (
    DayCreate,
    DayOut,
    DayUpdate,
    LegOut,
    StopCreate,
    StopOut,
    StopUpdate,
)

router = APIRouter(prefix="/trips/{trip_id}", tags=["itinerary"])

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]
Route = Annotated[Router, Depends(get_router)]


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
    return await service.update_day(db, access, routing, day_id, body)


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


@router.get("/legs")
async def list_legs(trip_id: uuid.UUID, access: AnyMember, db: Db) -> list[LegOut]:
    return await legs.list_legs(db, access.trip)


@router.post("/legs/recompute")
async def recompute_legs(
    trip_id: uuid.UUID, access: Editor, db: Db, routing: Route
) -> list[LegOut]:
    """Retry legs that could not be computed (routing outage, quota). Idempotent."""
    return await legs.recompute_missing(db, access.trip, routing)
