"""Which places a trip may reference. Shared by bookings and polls.

A place is usable by a trip when it is shared cache (`external_ref` set, usable by any trip) or
user-created and used by a live stop of that trip. Private places of other trips, places used only
by deleted stops, and deleted places are not usable.
"""

import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Day, Place, Stop


async def usable_in_trip(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> bool:
    place = await db.get(Place, place_id)
    if place is None or place.deleted_at is not None:
        return False
    if place.external_ref is not None:
        return True
    found = await db.scalar(
        select(Stop.id)
        .join(Day, Day.id == Stop.day_id)
        .where(
            Stop.place_id == place_id,
            Day.trip_id == trip_id,
            Stop.deleted_at.is_(None),
            Day.deleted_at.is_(None),
        )
        .limit(1)
    )
    return found is not None
