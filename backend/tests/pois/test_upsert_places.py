from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.geocoding import GeocodedPlace
from rumbo.pois.service import upsert_places
from rumbo.trips.models import Place


def _place(ref: str = "osm:node/77", opening_hours: str | None = None) -> GeocodedPlace:
    return GeocodedPlace(
        name="Camping Sol",
        longitude=-9.1,
        latitude=38.7,
        address=None,
        country_code="PT",
        timezone="Europe/Lisbon",
        category="campsite",
        external_ref=ref,
        opening_hours=opening_hours,
    )


async def _stored(db: AsyncSession, ref: str) -> Place:
    place = await db.scalar(select(Place).where(Place.external_ref == ref))
    assert place is not None
    return place


async def test_new_place_is_stored_with_opening_hours(db_session: AsyncSession) -> None:
    [place] = await upsert_places(db_session, [_place(opening_hours="Mo-Su 08:00-20:00")])
    assert place.opening_hours == "Mo-Su 08:00-20:00"


async def test_live_place_refreshes_stale_opening_hours(db_session: AsyncSession) -> None:
    await upsert_places(db_session, [_place(opening_hours="Mo-Su 08:00-18:00")])
    await upsert_places(db_session, [_place(opening_hours="Mo-Su 09:00-20:00")])
    assert (await _stored(db_session, "osm:node/77")).opening_hours == "Mo-Su 09:00-20:00"


async def test_missing_provider_hours_keep_stored_hours(db_session: AsyncSession) -> None:
    # Another caller (no hours in its data) must not erase hours a search stored earlier.
    await upsert_places(db_session, [_place(opening_hours="Mo-Su 08:00-20:00")])
    await upsert_places(db_session, [_place(opening_hours=None)])
    assert (await _stored(db_session, "osm:node/77")).opening_hours == "Mo-Su 08:00-20:00"


async def test_revived_place_takes_the_new_opening_hours(db_session: AsyncSession) -> None:
    [place] = await upsert_places(db_session, [_place(opening_hours="Mo 08:00-12:00")])
    place.deleted_at = datetime.now(UTC)
    await db_session.flush()
    await upsert_places(db_session, [_place(opening_hours="Tu 10:00-14:00")])
    revived = await _stored(db_session, "osm:node/77")
    assert revived.deleted_at is None
    assert revived.opening_hours == "Tu 10:00-14:00"
