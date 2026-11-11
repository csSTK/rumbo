"""Poll test helpers: a shared (cache) place for place references."""

import uuid

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Place


async def shared_place(db: AsyncSession) -> str:
    place = Place(
        name="Sintra",
        location=(-9.4, 38.8),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db.add(place)
    await db.commit()
    return str(place.id)
