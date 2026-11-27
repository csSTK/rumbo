import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.integrations.routing import MatrixRouter, get_router
from rumbo.trips import matrix
from rumbo.trips.access import TripAccess, require_trip_role
from rumbo.trips.schemas import TravelMatrixIn, TravelMatrixOut

router = APIRouter(prefix="/trips/{trip_id}", tags=["matrix"])


@router.post("/days/{day_id}/travel-matrix")
async def travel_matrix(
    trip_id: uuid.UUID,
    day_id: uuid.UUID,
    body: TravelMatrixIn,
    request: Request,
    access: Annotated[TripAccess, Depends(require_trip_role("editor"))],
    db: Annotated[AsyncSession, Depends(get_session)],
    routing: Annotated[MatrixRouter, Depends(get_router)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> TravelMatrixOut:
    """Travel-time matrix between a day's stops and an optional start place (editor or higher).
    Not stored."""
    return await matrix.travel_matrix(db, access, routing, request, settings, day_id, body)
