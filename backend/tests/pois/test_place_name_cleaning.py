"""Provider place names lose bidi/invisible characters before they are stored or compared."""

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.geocoding import GeocodedPlace
from rumbo.integrations.pois import PoiCategory, PoiResult
from rumbo.integrations.pois.overpass import LodgingResult
from rumbo.pois.accommodation import _from_lodging
from rumbo.pois.service import _to_geocoded, rank_search_results, upsert_places

DIRTY = "Camping\u202e S\u200bol\x07"


def _g(name: str, ref: str, lon: float = -9.1) -> GeocodedPlace:
    return GeocodedPlace(
        name=name,
        longitude=lon,
        latitude=38.7,
        address=None,
        country_code="PT",
        timezone="Europe/Lisbon",
        category="campsite",
        external_ref=ref,
    )


def test_geocoded_place_cleans_its_name() -> None:
    assert _g(DIRTY, "x:1").name == "Camping Sol"


async def test_upsert_stores_the_cleaned_name(db_session: AsyncSession) -> None:
    [place] = await upsert_places(db_session, [_g(DIRTY, "osm:node/901")])
    assert place.name == "Camping Sol"


async def test_search_dedupe_sees_cleaned_names() -> None:
    kept = rank_search_results([_g("Sol", "a:1"), _g("S\u200bol", "a:2")])
    assert len(kept) == 1


def test_poi_with_only_invisible_name_gets_the_fallback_name() -> None:
    r = PoiResult(
        osm_id="node/5",
        name="\u202e\u200b",
        category=PoiCategory.CAMPSITE,
        longitude=-9.1,
        latitude=38.7,
    )
    g = _to_geocoded(r)
    assert g is not None and g.name == "Campsite"


def test_lodging_with_only_invisible_name_is_dropped_and_others_are_cleaned() -> None:
    nameless = LodgingResult("node/6", "\u202e\u200b", -9.1, 38.7, "hotel")
    assert _from_lodging(nameless) is None
    g = _from_lodging(LodgingResult("node/7", "Ho\u200btel", -9.1, 38.7, "hotel"))
    assert g is not None and g.name == "Hotel"


def test_geocoded_place_cleans_address_and_category() -> None:
    g = GeocodedPlace(
        name="X",
        longitude=0,
        latitude=0,
        address="Rua\u202e A\u200b 1",
        country_code="PT",
        timezone="Europe/Lisbon",
        category="camp\u200bsite",
        external_ref="x:9",
    )
    assert (g.address, g.category) == ("Rua A 1", "campsite")
    blank = GeocodedPlace("X", 0, 0, "\u202e\u200b", "PT", "Europe/Lisbon", None, "x:10")
    assert blank.address is None
