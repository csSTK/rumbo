import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.calendar_feeds import service
from rumbo.calendar_feeds.schemas import CalendarFeedOut, CalendarFeedStatus
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.trips.access import TripAccess, require_trip_role

# Every member (viewer and up) manages only their own feed; non-members get 404.
router = APIRouter(prefix="/trips/{trip_id}/calendar-feed", tags=["calendar"])

Db = Annotated[AsyncSession, Depends(get_session)]
Member = Annotated[TripAccess, Depends(require_trip_role("viewer"))]


@router.get("")
async def get_calendar_feed_status(
    trip_id: uuid.UUID, access: Member, db: Db
) -> CalendarFeedStatus:
    return await service.feed_status(db, access.trip.id, access.user.id)


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_calendar_feed(
    trip_id: uuid.UUID,
    access: Member,
    db: Db,
    settings: Annotated[Settings, Depends(get_settings)],
) -> CalendarFeedOut:
    return await service.create_or_rotate(
        db, access.trip.id, access.user.id, settings.public_app_url
    )


@router.delete("", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_calendar_feed(trip_id: uuid.UUID, access: Member, db: Db) -> Response:
    await service.revoke(db, access.trip.id, access.user.id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
