"""ORM-level trip and place factories for model tests (flush, return the model)."""

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Place, Trip


async def _trip(db: AsyncSession, **kwargs: object) -> Trip:
    trip = Trip(title="Portugal", travel_style="road_trip", **kwargs)
    db.add(trip)
    await db.flush()
    return trip


async def _place(db: AsyncSession, name: str = "Cabo da Roca", **kwargs: object) -> Place:
    place = Place(
        name=name,
        location=(-9.5, 38.78),
        country_code="PT",
        timezone="Europe/Lisbon",
        **kwargs,
    )
    db.add(place)
    await db.flush()
    return place
