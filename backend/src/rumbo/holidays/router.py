import datetime as dt
import uuid
from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.db import get_session
from rumbo.holidays import service
from rumbo.holidays.schemas import DayHolidaysOut
from rumbo.integrations.holidays import HolidaySource, get_holiday_source
from rumbo.trips.access import TripAccess, require_trip_role

router = APIRouter(prefix="/trips/{trip_id}", tags=["holidays"])


@router.get("/holidays")
async def trip_holidays(
    trip_id: uuid.UUID,
    access: Annotated[TripAccess, Depends(require_trip_role("viewer"))],
    db: Annotated[AsyncSession, Depends(get_session)],
    source: Annotated[HolidaySource, Depends(get_holiday_source)],
) -> list[DayHolidaysOut]:
    """Public holidays on the trip's days, by each day's own country (any member)."""
    out = await service.trip_holidays(db, source, access.trip, dt.datetime.now(dt.UTC))
    await db.commit()
    return out
