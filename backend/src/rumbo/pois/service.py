from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.geocoding import GeocodedPlace
from rumbo.pois.schemas import PlaceOut
from rumbo.trips.models import Place


def _apply(place: Place, g: GeocodedPlace) -> None:
    place.name = g.name
    place.location = (g.longitude, g.latitude)
    place.address = g.address
    place.country_code = g.country_code
    place.timezone = g.timezone
    place.category = g.category
    place.deleted_at = None


def to_out(place: Place) -> PlaceOut:
    lon, lat = place.location
    return PlaceOut(
        id=place.id,
        name=place.name,
        longitude=lon,
        latitude=lat,
        address=place.address,
        country_code=place.country_code,
        timezone=place.timezone,
        category=place.category,
    )


async def _get_by_ref(session: AsyncSession, ref: str) -> Place | None:
    # Includes soft-deleted rows: uq_places_external_ref is not partial.
    return await session.scalar(select(Place).where(Place.external_ref == ref))


async def upsert_places(session: AsyncSession, results: list[GeocodedPlace]) -> list[Place]:
    """Store provider results once (keyed by `external_ref`) and return the shared rows.

    Existing live rows are reused unchanged; a soft-deleted row is revived and refreshed.
    """
    places: list[Place] = []
    for g in results:
        place = await _get_by_ref(session, g.external_ref)
        if place is None:
            place = Place(external_ref=g.external_ref, **_fields(g))
            try:
                async with session.begin_nested():
                    session.add(place)
            except IntegrityError:
                # Lost a race with another request inserting the same ref: use theirs.
                place = await _get_by_ref(session, g.external_ref)
                if place is None:
                    raise
        if place.deleted_at is not None:
            _apply(place, g)
        places.append(place)
    await session.flush()
    return places


def _fields(g: GeocodedPlace) -> dict[str, object]:
    return {
        "name": g.name,
        "location": (g.longitude, g.latitude),
        "address": g.address,
        "country_code": g.country_code,
        "timezone": g.timezone,
        "category": g.category,
    }
