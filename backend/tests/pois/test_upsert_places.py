from dataclasses import replace
from datetime import UTC, datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.geocoding import GeocodedPlace
from rumbo.pois.service import upsert_places
from rumbo.trips.models import Place

BBOX = (-9.3, 38.6, -8.9, 38.9)


def _place(
    ref: str = "osm:node/77",
    opening_hours: str | None = None,
    bbox: tuple[float, float, float, float] | None = None,
) -> GeocodedPlace:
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
        bbox=bbox,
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


async def test_new_place_keeps_the_geocoder_bbox(db_session: AsyncSession) -> None:
    [place] = await upsert_places(db_session, [_place(bbox=BBOX)])
    assert place.bbox == BBOX


async def test_place_without_bbox_stores_none(db_session: AsyncSession) -> None:
    [place] = await upsert_places(db_session, [_place()])
    assert place.bbox is None


async def test_later_result_without_bbox_keeps_stored_bbox(db_session: AsyncSession) -> None:
    await upsert_places(db_session, [_place(bbox=BBOX)])
    [place] = await upsert_places(db_session, [_place(bbox=None)])
    assert place.bbox == BBOX


async def test_later_result_with_bbox_refreshes_it(db_session: AsyncSession) -> None:
    await upsert_places(db_session, [_place(bbox=BBOX)])
    [place] = await upsert_places(db_session, [_place(bbox=(-9.4, 38.5, -8.8, 39.0))])
    assert place.bbox == (-9.4, 38.5, -8.8, 39.0)


async def test_invalid_bbox_is_dropped_not_stored(db_session: AsyncSession) -> None:
    [place] = await upsert_places(db_session, [_place(bbox=(-8.9, 38.6, -9.3, 38.9))])
    assert place.bbox is None


async def test_antimeridian_bbox_is_stored(db_session: AsyncSession) -> None:
    fiji = (177.2, -17.0, -179.8, -16.0)
    [place] = await upsert_places(db_session, [_place(bbox=fiji)])
    assert place.bbox == fiji


async def test_reused_place_stored_as_zz_gets_its_country_from_the_point(
    db_session: AsyncSession,
) -> None:
    [place] = await upsert_places(db_session, [_place()])
    place.country_code = "ZZ"  # stored before OSM POIs resolved a country
    await db_session.flush()
    stored = replace(_place(), country_code="ZZ")  # the provider result has none either
    await upsert_places(db_session, [stored])
    assert (await _stored(db_session, "osm:node/77")).country_code == "PT"


async def test_reused_place_keeps_zz_when_the_point_has_no_country(
    db_session: AsyncSession,
) -> None:
    g = replace(_place(), longitude=-30.0, latitude=30.0, country_code="ZZ")
    await upsert_places(db_session, [g])
    await upsert_places(db_session, [g])
    assert (await _stored(db_session, "osm:node/77")).country_code == "ZZ"


async def test_known_country_is_never_overwritten_by_the_lookup(db_session: AsyncSession) -> None:
    g = replace(_place(), country_code="MC")  # tag differs from the point lookup (PT)
    await upsert_places(db_session, [g])
    await upsert_places(db_session, [g])
    assert (await _stored(db_session, "osm:node/77")).country_code == "MC"


def _city(category: str | None = "city", settlement: bool = True) -> GeocodedPlace:
    return replace(
        _place(ref="maptiler:city/1", bbox=BBOX),
        name="Hamburg",
        category=category,
        settlement=settlement,
    )


async def test_cached_city_without_category_gets_the_settlement_category(
    db_session: AsyncSession,
) -> None:
    await upsert_places(db_session, [_city(category=None)])  # stored before the category fix
    [place] = await upsert_places(db_session, [_city()])
    assert place.category == "city"
    assert (await _stored(db_session, "maptiler:city/1")).category == "city"


async def test_cached_category_is_never_overwritten(db_session: AsyncSession) -> None:
    await upsert_places(db_session, [_city(category="municipality")])
    [place] = await upsert_places(db_session, [_city(category="city")])
    assert place.category == "municipality"


async def test_cached_place_without_category_stays_so_for_a_poi(
    db_session: AsyncSession,
) -> None:
    await upsert_places(db_session, [_city(category=None, settlement=False)])
    [place] = await upsert_places(db_session, [_city(category="campsite", settlement=False)])
    assert place.category is None
