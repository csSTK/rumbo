"""Trip row lock shared by every writer that must not race a member removal or an itinerary edit."""

import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Trip


async def lock_trip(db: AsyncSession, trip_id: uuid.UUID) -> None:
    """Serialize concurrent edits of one trip (itinerary, members and their per-member rows)."""
    await db.execute(select(Trip.id).where(Trip.id == trip_id).with_for_update())
