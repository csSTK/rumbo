import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request
from pydantic import AwareDatetime
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.integrations.routing import TransitRouter, get_transit_router
from rumbo.trips import transit
from rumbo.trips.access import TripAccess, require_trip_role
from rumbo.trips.schemas import TransitPlanOut

router = APIRouter(prefix="/trips/{trip_id}", tags=["transit"])


@router.get("/transit")
async def transit_plan(
    trip_id: uuid.UUID,
    request: Request,
    from_stop: uuid.UUID,
    to_stop: uuid.UUID,
    at: AwareDatetime,
    access: Annotated[TripAccess, Depends(require_trip_role("viewer"))],
    db: Annotated[AsyncSession, Depends(get_session)],
    transit_router: Annotated[TransitRouter, Depends(get_transit_router)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> TransitPlanOut:
    """Public-transport plan between two stops of a city trip (viewer or higher). Not stored."""
    return await transit.plan(db, access, transit_router, request, settings, from_stop, to_stop, at)
