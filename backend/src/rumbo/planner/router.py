import uuid
from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.db import get_session
from rumbo.planner import service
from rumbo.planner.schemas import IssueOut
from rumbo.trips.access import TripAccess, require_trip_role

router = APIRouter(prefix="/trips/{trip_id}", tags=["planner"])

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]


@router.get("/feasibility")
async def feasibility(trip_id: uuid.UUID, access: AnyMember, db: Db) -> list[IssueOut]:
    return await service.check_trip(db, access.trip)
