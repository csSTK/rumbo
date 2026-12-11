import itertools
import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.config import Settings
from rumbo.integrations.pois import (
    PoiCategory,
    PoiError,
    PoiResult,
    PoiResults,
    PoiServices,
    PoiTimeoutError,
    get_poi_source,
)
from rumbo.pois.service import POI_LIMIT
from rumbo.trips.models import Day, Place, RouteLeg, Stop
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.trips import _day, _place, _stop, _trip

NEARBY = "/api/places/nearby"
LINE = [(-9.14, 38.72), (-8.9, 39.5), (-8.61, 41.15)]


def _poi(osm_id: str, category: PoiCategory = PoiCategory.CAMPSITE, **kw) -> PoiResult:  # type: ignore[no-untyped-def]
    values = {
        "osm_id": osm_id,
        "name": f"POI {osm_id}",
        "longitude": -9.1,
        "latitude": 38.7,
        "category": category,
    }
    return PoiResult(**{**values, **kw})


class FakeSource:
    def __init__(self) -> None:
        self.by_category: dict[PoiCategory, list[PoiResult]] = {
            PoiCategory.CAMPSITE: [_poi("node/1", opening_hours="Mo-Su 08:00-20:00")],
            PoiCategory.FUEL: [_poi("node/2", PoiCategory.FUEL)],
        }
        self.error: Exception | None = None
        self.truncated = False
        self.calls: list[tuple[str, object, int, list[PoiCategory], int | None]] = []

    async def _answer(self, kind, where, radius_m, categories, limit):  # type: ignore[no-untyped-def]
        self.calls.append((kind, where, radius_m, list(categories), limit))
        if self.error:
            raise self.error
        out = PoiResults(r for c in categories for r in self.by_category.get(c, []))
        out.truncated = self.truncated
        return out

    async def search_around(self, point, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        return await self._answer("around", point, radius_m, categories, limit)

    async def search_along(self, line, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        return await self._answer("along", line, radius_m, categories, limit)

    async def search_indoor(self, point, radius_m, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("not used by this test")

    async def search_bbox(self, bbox, categories, limit=None):  # type: ignore[no-untyped-def]
        return await self._answer("bbox", bbox, 0, categories, limit)


@pytest.fixture
def source() -> FakeSource:
    return FakeSource()


@pytest.fixture
async def alice(make_actor, source: FakeSource):  # type: ignore[no-untyped-def]
    actor = await make_actor("alice@example.com")
    actor.app.dependency_overrides[get_poi_source] = lambda: source
    return actor


async def _count(db: AsyncSession) -> int:
    return await db.scalar(select(func.count()).select_from(Place)) or 0


async def _trip_with_leg(actor, db: AsyncSession, geometry=LINE):  # type: ignore[no-untyped-def]
    trip = (await actor.post("/api/trips", {"title": "T", "travel_style": "road_trip"})).json()
    day = Day(trip_id=uuid.UUID(trip["id"]), position=0)
    db.add(day)
    await db.flush()
    place = Place(name="P", location=(-9.5, 38.78), country_code="PT", timezone="Europe/Lisbon")
    db.add(place)
    await db.flush()
    a = Stop(day_id=day.id, position=0, place_id=place.id)
    b = Stop(day_id=day.id, position=1, place_id=place.id)
    db.add_all([a, b])
    await db.flush()
    leg = RouteLeg(
        trip_id=day.trip_id,
        from_stop_id=a.id,
        to_stop_id=b.id,
        mode="drive",
        distance_m=1000,
        duration_s=60,
        geometry=geometry,
        computed_at=datetime.now(UTC),
    )
    db.add(leg)
    await db.flush()
    return trip["id"], str(leg.id)


async def test_nearby_requires_sign_in(alice, source) -> None:  # type: ignore[no-untyped-def]
    alice.client.cookies.clear()
    r = await alice.get(f"{NEARBY}?near=-9.1,38.7&category=campsite")
    assert r.status_code == 401
    assert source.calls == []


async def test_nearby_upserts_places_with_ref_category_and_hours(
    alice, source, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    r = await alice.get(f"{NEARBY}?near=-9.1,38.7&category=campsite&radius_km=5")
    assert r.status_code == 200, r.text
    [item] = r.json()
    assert item["name"] == "POI node/1" and item["category"] == "campsite"
    assert item["opening_hours"] == "Mo-Su 08:00-20:00"
    assert "external_ref" not in item
    assert source.calls[0][0] == "around" and source.calls[0][2] == 5000
    place = await db_session.scalar(select(Place))
    assert place is not None
    assert place.external_ref == "osm:node/1"
    assert place.category == "campsite"
    assert place.opening_hours == "Mo-Su 08:00-20:00"
    assert str(place.id) == item["id"]
    assert place.timezone == "Europe/Lisbon"


async def test_second_identical_query_is_served_from_cache(
    alice, source, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    url = f"{NEARBY}?near=-9.1,38.7&category=campsite"
    first = (await alice.get(url)).json()
    second = (await alice.get(url)).json()
    assert first == second
    assert len(source.calls) == 1
    assert await _count(db_session) == 1


async def test_cache_key_rounds_the_point_and_separates_categories(alice, source) -> None:  # type: ignore[no-untyped-def]
    await alice.get(f"{NEARBY}?near=-9.1001,38.7001&category=campsite")
    await alice.get(f"{NEARBY}?near=-9.1002,38.7002&category=campsite")
    assert len(source.calls) == 1
    await alice.get(f"{NEARBY}?near=-9.1001,38.7001&category=fuel")
    assert len(source.calls) == 2


async def test_each_category_is_queried_on_its_own(alice, source) -> None:  # type: ignore[no-untyped-def]
    r = await alice.get(f"{NEARBY}?near=-9.1,38.7&category=campsite&category=fuel")
    assert {i["category"] for i in r.json()} == {"campsite", "fuel"}
    assert [c[3] for c in source.calls] == [[PoiCategory.CAMPSITE], [PoiCategory.FUEL]]


async def test_truncated_results_are_not_cached(  # type: ignore[no-untyped-def]
    alice, source, db_session: AsyncSession
) -> None:
    ids = itertools.count(100)
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    url = f"/api/trips/{trip_id}/pois?category=campsite&leg_id={leg_id}"
    # A full answer (as long as the cap) may be truncated: ask the provider again next time.
    source.by_category[PoiCategory.CAMPSITE] = [_poi(f"node/{next(ids)}") for _ in range(POI_LIMIT)]
    await alice.get(url)
    await alice.get(url)
    assert len(source.calls) == 2
    assert source.calls[0][4] == POI_LIMIT
    # A shorter answer is complete and cached.
    source.by_category[PoiCategory.CAMPSITE] = [_poi("node/1")]
    await alice.get(url + "&radius_km=7")
    await alice.get(url + "&radius_km=7")
    assert len(source.calls) == 3


async def test_provider_failure_is_502_without_writes_or_cache(
    alice, source, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    url = f"{NEARBY}?near=-9.1,38.7&category=campsite&category=fuel"
    for error in (PoiError("x"), PoiTimeoutError("t")):
        source.error = error
        assert (await alice.get(url)).status_code == 502
        assert await _count(db_session) == 0
    source.error = None
    assert (await alice.get(url)).status_code == 200
    assert await _count(db_session) == 2


async def test_failure_after_one_category_succeeded_writes_nothing(
    alice, source, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    real = source.search_around

    async def flaky(point, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        if categories == [PoiCategory.FUEL]:
            raise PoiError("boom")
        return await real(point, radius_m, categories, limit)

    source.search_around = flaky  # type: ignore[method-assign]
    r = await alice.get(f"{NEARBY}?near=-9.1,38.7&category=campsite&category=fuel")
    assert r.status_code == 502
    assert await _count(db_session) == 0


@pytest.mark.parametrize(
    "query",
    [
        "near=-9.1,38.7",
        "category=campsite",
        "near=abc&category=campsite",
        "near=200,38.7&category=campsite",
        "near=-9.1,38.7&category=casino",
        "near=-9.1,38.7&category=campsite&radius_km=0",
        "near=-9.1,38.7&category=campsite&radius_km=51",
    ],
)
async def test_nearby_validates_input(alice, source, query: str) -> None:  # type: ignore[no-untyped-def]
    assert (await alice.get(f"{NEARBY}?{query}")).status_code == 422
    assert source.calls == []


async def test_provider_input_error_is_422(alice, source, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    # The adapter's own argument checks (radius, coordinate, corridor) reject bad input.
    source.error = ValueError("invalid coordinate")
    assert (await alice.get(f"{NEARBY}?near=-9.1,38.7&category=campsite")).status_code == 422
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    r = await alice.get(f"/api/trips/{trip_id}/pois?category=campsite&leg_id={leg_id}")
    assert r.status_code == 422


async def test_internal_value_error_is_500_not_422(alice, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    # A ValueError from storing or converting results is a programming error, not bad input:
    # it must escape the router unmapped (an HTTPException 422 would hide it). The app's
    # catch-all handler turns an unmapped error into a 500 "internal_error" response.
    async def broken_upsert(session, results):  # type: ignore[no-untyped-def]
        raise ValueError("bug while storing places")

    monkeypatch.setattr("rumbo.pois.service.upsert_places", broken_upsert)
    with pytest.raises(ValueError, match="bug while storing places"):
        await alice.get(f"{NEARBY}?near=-9.1,38.7&category=campsite")


async def test_nearby_rate_limit_is_per_user(make_actor, source, settings: Settings) -> None:  # type: ignore[no-untyped-def]
    limit = settings.poi_rate_limit
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    for actor in (a, b):
        actor.app.dependency_overrides[get_poi_source] = lambda: source
    url = f"{NEARBY}?near=-9.1,38.7&category=campsite"
    for _ in range(limit):
        assert (await a.get(url)).status_code == 200
    assert (await a.get(url)).status_code == 429
    assert (await b.get(url)).status_code == 200


async def test_trip_pois_use_the_leg_corridor(alice, source, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    r = await alice.get(f"/api/trips/{trip_id}/pois?category=campsite&leg_id={leg_id}&radius_km=3")
    assert r.status_code == 200, r.text
    assert [i["name"] for i in r.json()] == ["POI node/1"]
    kind, line, radius, _, _ = source.calls[0]
    assert kind == "along" and radius == 3000
    assert [tuple(p) for p in line] == LINE  # type: ignore[attr-defined]
    await alice.get(f"/api/trips/{trip_id}/pois?category=campsite&leg_id={leg_id}&radius_km=3")
    assert len(source.calls) == 1


async def test_in_place_leg_update_bumps_version_and_refetches_corridor_pois(  # type: ignore[no-untyped-def]
    alice, source, db_session: AsyncSession
) -> None:
    # Guards the version part of the cache key for in-place updates. The real recompute never
    # updates a leg in place (it inserts a new leg), see the test below.
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    url = f"/api/trips/{trip_id}/pois?category=campsite&leg_id={leg_id}"
    await alice.get(url)
    await alice.get(url)
    assert len(source.calls) == 1
    leg = await db_session.get(RouteLeg, uuid.UUID(leg_id))
    assert leg is not None
    new_line = [(-9.2, 38.7), (-8.5, 40.0), (-8.61, 41.15)]
    leg.geometry = new_line
    await db_session.flush()
    assert leg.version == 2
    r = await alice.get(url)
    assert r.status_code == 200, r.text
    assert len(source.calls) == 2
    assert [tuple(p) for p in source.calls[1][1]] == new_line  # type: ignore[attr-defined]


async def test_real_leg_recompute_retires_the_old_leg_and_refetches_its_corridor_pois(
    alice, source, db_session: AsyncSession
) -> None:
    router = FakeRouter()
    _use(alice, router)
    trip_id = await _trip(alice, vehicle_profile="car")
    day = await _day(alice, trip_id)
    place = await _place(db_session)
    a, b, c = [await _stop(alice, trip_id, day["id"], place) for _ in range(3)]

    async def leg_id(from_stop: dict[str, str], to_stop: dict[str, str]) -> str:
        leg = await db_session.scalar(
            select(RouteLeg).where(
                RouteLeg.from_stop_id == uuid.UUID(from_stop["id"]),
                RouteLeg.to_stop_id == uuid.UUID(to_stop["id"]),
                RouteLeg.deleted_at.is_(None),
            )
        )
        assert leg is not None
        return str(leg.id)

    old_url = f"/api/trips/{trip_id}/pois?category=campsite&leg_id={await leg_id(a, b)}"
    await alice.get(old_url)
    await alice.get(old_url)
    assert len(source.calls) == 1
    # Moving B to position 2 reorders the day to A, C, B: the legs A-B and B-C are retired
    # (soft-deleted) and the legs A-C and C-B are routed fresh, as new rows with new ids.
    r = await alice.patch(f"/api/trips/{trip_id}/stops/{b['id']}", {"position": 2})
    assert r.status_code == 200, r.text
    assert (await alice.get(old_url)).status_code == 404
    new_url = f"/api/trips/{trip_id}/pois?category=campsite&leg_id={await leg_id(a, c)}"
    r = await alice.get(new_url)
    assert r.status_code == 200, r.text
    assert len(source.calls) == 2


async def test_trip_pois_non_member_gets_404(make_actor, alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    bob = await make_actor("bob@example.com")
    bob.app.dependency_overrides[get_poi_source] = lambda: source
    r = await bob.get(f"/api/trips/{trip_id}/pois?category=campsite&leg_id={leg_id}")
    assert r.status_code == 404
    assert source.calls == []


async def test_trip_pois_viewer_may_search(make_actor, alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    await alice.invite(trip_id, "v@example.com", "viewer")
    v = await make_actor("v@example.com")
    v.app.dependency_overrides[get_poi_source] = lambda: source
    r = await v.get(f"/api/trips/{trip_id}/pois?category=campsite&leg_id={leg_id}")
    assert r.status_code == 200


async def test_trip_pois_unknown_leg_or_other_trips_leg_is_404(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    other_trip, _ = await _trip_with_leg(alice, db_session)
    for lid in (str(uuid.uuid4()),):
        r = await alice.get(f"/api/trips/{trip_id}/pois?category=campsite&leg_id={lid}")
        assert r.status_code == 404
    r = await alice.get(f"/api/trips/{other_trip}/pois?category=campsite&leg_id={leg_id}")
    assert r.status_code == 404
    assert source.calls == []


async def test_trip_pois_leg_without_geometry_is_422(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session, geometry=None)
    r = await alice.get(f"/api/trips/{trip_id}/pois?category=campsite&leg_id={leg_id}")
    assert r.status_code == 422
    assert source.calls == []


async def test_trip_pois_provider_failure_is_502(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    base = await _count(db_session)
    source.error = PoiTimeoutError("t")
    r = await alice.get(f"/api/trips/{trip_id}/pois?category=campsite&leg_id={leg_id}")
    assert r.status_code == 502
    assert await _count(db_session) == base


async def test_adapter_reported_truncation_is_not_cached(  # type: ignore[no-untyped-def]
    alice, source, db_session: AsyncSession
) -> None:
    # Cap reached upstream but a malformed element was dropped: fewer than POI_LIMIT results.
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    url = f"/api/trips/{trip_id}/pois?category=campsite&leg_id={leg_id}"
    source.truncated = True
    await alice.get(url)
    await alice.get(url)
    assert len(source.calls) == 2


async def _stored_countries(db: AsyncSession) -> dict[str, str]:
    return {p.external_ref: p.country_code for p in (await db.scalars(select(Place))).all()}


async def test_poi_in_france_is_stored_as_fr_without_a_tag(  # type: ignore[no-untyped-def]
    alice, source, db_session: AsyncSession
) -> None:
    source.by_category[PoiCategory.CAMPSITE] = [_poi("node/10", longitude=2.35, latitude=48.85)]
    r = await alice.get(f"{NEARBY}?near=2.35,48.85&category=campsite&radius_km=5")
    assert r.status_code == 200, r.text
    assert r.json()[0]["country_code"] == "FR"
    assert await _stored_countries(db_session) == {"osm:node/10": "FR"}


async def test_addr_country_tag_wins_over_the_point_lookup(  # type: ignore[no-untyped-def]
    alice, source, db_session: AsyncSession
) -> None:
    # Point lies in France but the tag says Monaco-style enclave data: the tag is used.
    source.by_category[PoiCategory.CAMPSITE] = [
        _poi("node/11", longitude=2.35, latitude=48.85, country_code="MC")
    ]
    await alice.get(f"{NEARBY}?near=2.35,48.85&category=campsite&radius_km=5")
    assert await _stored_countries(db_session) == {"osm:node/11": "MC"}


async def test_poi_without_resolvable_country_is_unknown(  # type: ignore[no-untyped-def]
    alice, source, db_session: AsyncSession
) -> None:
    source.by_category[PoiCategory.CAMPSITE] = [_poi("node/12", longitude=-30.0, latitude=30.0)]
    await alice.get(f"{NEARBY}?near=-30,30&category=campsite&radius_km=5")
    assert await _stored_countries(db_session) == {"osm:node/12": "ZZ"}


async def test_changed_provider_hours_refresh_the_stored_place(  # type: ignore[no-untyped-def]
    alice, source, db_session: AsyncSession
) -> None:
    # A different point rounds to a new cache key, so the search reaches the provider again.
    await alice.get(f"{NEARBY}?near=-9.1,38.7&category=campsite")
    source.by_category[PoiCategory.CAMPSITE] = [_poi("node/1", opening_hours="Mo-Fr 09:00-17:00")]
    r = await alice.get(f"{NEARBY}?near=-9.4,38.9&category=campsite")
    assert r.status_code == 200, r.text
    assert r.json()[0]["opening_hours"] == "Mo-Fr 09:00-17:00"
    place = await db_session.scalar(select(Place).where(Place.external_ref == "osm:node/1"))
    assert place is not None
    assert place.opening_hours == "Mo-Fr 09:00-17:00"


async def test_city_category_returns_places_and_hits_cache(
    alice, source, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    source.by_category[PoiCategory.MUSEUM] = [_poi("node/9", PoiCategory.MUSEUM)]
    url = f"{NEARBY}?near=-9.1,38.7&category=museum"
    first = await alice.get(url)
    assert first.status_code == 200
    assert [(i["name"], i["category"]) for i in first.json()] == [("POI node/9", "museum")]
    assert (await alice.get(url)).json() == first.json()
    assert len(source.calls) == 1
    assert source.calls[0][3] == [PoiCategory.MUSEUM]


@pytest.mark.parametrize("category", ["sight", "museum", "food", "cafe", "bar", "park"])
async def test_every_city_category_is_accepted(alice, source, category: str) -> None:  # type: ignore[no-untyped-def]
    assert (await alice.get(f"{NEARBY}?near=-9.1,38.7&category={category}")).status_code == 200


async def test_nearby_caches_a_capped_answer_but_corridor_does_not(  # type: ignore[no-untyped-def]
    alice, source, db_session: AsyncSession
) -> None:
    ids = itertools.count(1000)
    source.by_category[PoiCategory.SIGHT] = [
        _poi(f"node/{next(ids)}", PoiCategory.SIGHT) for _ in range(POI_LIMIT)
    ]
    url = f"{NEARBY}?near=12.57,55.69&category=sight&radius_km=1.5"
    first = (await alice.get(url)).json()
    second = (await alice.get(url)).json()
    assert len(first) == POI_LIMIT
    assert first == second
    assert len(source.calls) == 1
    assert source.calls[0][2] == 1500
    # Another radius is another cache entry.
    await alice.get(url.replace("1.5", "2"))
    assert len(source.calls) == 2
    # The corridor endpoint keeps never caching a capped answer.
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    corridor = f"/api/trips/{trip_id}/pois?category=campsite&leg_id={leg_id}"
    source.by_category[PoiCategory.CAMPSITE] = [_poi(f"node/{next(ids)}") for _ in range(POI_LIMIT)]
    await alice.get(corridor)
    await alice.get(corridor)
    assert len(source.calls) == 4


CITY_BBOX = "-9.23,38.69,-9.09,38.80"  # ~12 km x 12 km: Lisbon-sized


async def test_nearby_with_antimeridian_bbox_falls_back_to_point_and_radius(alice, source) -> None:  # type: ignore[no-untyped-def]
    r = await alice.get(f"{NEARBY}?near=179.9,-17&category=sight&bbox=177.2,-17.1,-179.8,-16.9")
    assert r.status_code == 200, r.text
    [(kind, *_)] = source.calls
    assert kind == "around"


async def test_nearby_with_bbox_queries_inside_the_box_not_around(alice, source) -> None:  # type: ignore[no-untyped-def]
    r = await alice.get(f"{NEARBY}?near=-9.1,38.7&category=sight&bbox={CITY_BBOX}&radius_km=1.5")
    assert r.status_code == 200, r.text
    [(kind, where, _, cats, _)] = source.calls
    assert kind == "bbox"
    # The box is clipped to the radius around the anchor, so the provider cap applies to the
    # part of the city the user is near.
    min_lon, min_lat, max_lon, max_lat = where
    assert -9.23 < min_lon < -9.1 < max_lon <= -9.09
    assert 38.69 <= min_lat < 38.7 < max_lat < 38.8
    assert max_lat - min_lat < 0.04
    assert cats == [PoiCategory.SIGHT]


async def test_nearby_bbox_results_are_sorted_by_distance_to_the_anchor(alice, source) -> None:  # type: ignore[no-untyped-def]
    source.by_category[PoiCategory.SIGHT] = [
        _poi("node/far", PoiCategory.SIGHT, longitude=-9.12, latitude=38.72),
        _poi("node/near", PoiCategory.SIGHT, longitude=-9.1005, latitude=38.7005),
        _poi("node/mid", PoiCategory.SIGHT, longitude=-9.105, latitude=38.705),
    ]
    r = await alice.get(f"{NEARBY}?near=-9.1,38.7&category=sight&bbox={CITY_BBOX}&radius_km=5")
    assert r.status_code == 200, r.text
    assert [p["name"] for p in r.json()] == ["POI node/near", "POI node/mid", "POI node/far"]


async def test_nearby_bbox_not_around_the_anchor_keeps_the_whole_box(alice, source) -> None:  # type: ignore[no-untyped-def]
    r = await alice.get(f"{NEARBY}?near=-8.0,41.0&category=sight&bbox={CITY_BBOX}&radius_km=1.5")
    assert r.status_code == 200
    [(_, where, _, _, _)] = source.calls
    assert where == (-9.23, 38.69, -9.09, 38.8)


async def test_nearby_bbox_cache_is_separate_from_point_radius(alice, source) -> None:  # type: ignore[no-untyped-def]
    base = f"{NEARBY}?near=-9.1,38.7&category=sight&radius_km=1.5"
    await alice.get(base)
    await alice.get(f"{base}&bbox={CITY_BBOX}")
    assert [c[0] for c in source.calls] == ["around", "bbox"]
    await alice.get(f"{base}&bbox={CITY_BBOX}")
    assert len(source.calls) == 2  # the same box is answered from the cache


async def test_nearby_bbox_over_the_cap_falls_back_to_point_and_radius(alice, source) -> None:  # type: ignore[no-untyped-def]
    # ~110 km wide: a region, not a city.
    r = await alice.get(f"{NEARBY}?near=-9.1,38.7&category=sight&bbox=-10,38,-9,39&radius_km=1.5")
    assert r.status_code == 200
    [(kind, where, radius_m, _, _)] = source.calls
    assert (kind, radius_m) == ("around", 1500)
    assert where == (-9.1, 38.7)


@pytest.mark.parametrize(
    "bbox", ["1,2,3", "a,b,c,d", "5,5,1,1", "-181,0,0,1", "nan,0,1,1", "inf,0,1,1", "1,2,3,4,5", ""]
)
async def test_nearby_rejects_invalid_bbox(alice, source, bbox: str) -> None:  # type: ignore[no-untyped-def]
    r = await alice.get(f"{NEARBY}?near=-9.1,38.7&category=sight&bbox={bbox}")
    assert r.status_code == 422
    assert source.calls == []


@pytest.mark.parametrize(
    ("category", "fallback"),
    [
        (PoiCategory.OVERNIGHT_PARKING, "Overnight parking"),
        (PoiCategory.DUMP_STATION, "Dump station"),
    ],
)
async def test_unnamed_camper_result_gets_a_fallback_name(  # type: ignore[no-untyped-def]
    alice, source, category: PoiCategory, fallback: str
) -> None:
    source.by_category[category] = [_poi("node/70", category, name=None)]
    res = await alice.get(f"{NEARBY}?near=-9.1,38.7&category={category.value}")
    assert res.status_code == 200
    assert [(i["name"], i["category"]) for i in res.json()] == [(fallback, category.value)]


SERVICE_KEYS = {
    "water",
    "dump_grey",
    "dump_black",
    "power",
    "toilets",
    "showers",
    "fee",
    "max_stay",
    "website",
}


async def test_overnight_parking_returns_services_with_unknowns_null(  # type: ignore[no-untyped-def]
    alice, source
) -> None:
    source.by_category[PoiCategory.OVERNIGHT_PARKING] = [
        _poi(
            "node/30",
            PoiCategory.OVERNIGHT_PARKING,
            services=PoiServices(water=True, fee=False, max_stay="48 h"),
        )
    ]
    res = await alice.get(f"{NEARBY}?near=-9.1,38.7&category=overnight_parking")
    assert res.status_code == 200, res.text
    [item] = res.json()
    assert set(item["services"]) == SERVICE_KEYS
    assert item["services"]["water"] is True
    assert item["services"]["fee"] is False
    assert item["services"]["max_stay"] == "48 h"
    # Unknown tags stay null, never false.
    assert item["services"]["dump_black"] is None
    assert item["services"]["power"] is None


async def test_dump_station_returns_its_services_on_nearby(alice, source) -> None:  # type: ignore[no-untyped-def]
    source.by_category[PoiCategory.DUMP_STATION] = [
        _poi(
            "node/31",
            PoiCategory.DUMP_STATION,
            services=PoiServices(
                dump_black=True,
                dump_grey=False,
                water=True,
                website="https://example.com/dump",
            ),
        )
    ]
    res = await alice.get(f"{NEARBY}?near=-9.1,38.7&category=dump_station")
    assert res.status_code == 200, res.text
    [item] = res.json()
    assert item["category"] == "dump_station"
    assert item["services"]["dump_black"] is True
    assert item["services"]["dump_grey"] is False
    assert item["services"]["website"] == "https://example.com/dump"
    assert item["services"]["showers"] is None


async def test_trip_pois_return_services_for_dump_stations(  # type: ignore[no-untyped-def]
    alice, source, db_session: AsyncSession
) -> None:
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    source.by_category[PoiCategory.DUMP_STATION] = [
        _poi("way/32", PoiCategory.DUMP_STATION, services=PoiServices(dump_black=True))
    ]
    r = await alice.get(f"/api/trips/{trip_id}/pois?category=dump_station&leg_id={leg_id}")
    assert r.status_code == 200, r.text
    [item] = r.json()
    assert source.calls[0][0] == "along"
    assert item["services"]["dump_black"] is True
    assert item["services"]["water"] is None


async def test_cache_hit_returns_the_same_services(alice, source) -> None:  # type: ignore[no-untyped-def]
    source.by_category[PoiCategory.OVERNIGHT_PARKING] = [
        _poi(
            "node/33",
            PoiCategory.OVERNIGHT_PARKING,
            services=PoiServices(power=True, toilets=False),
        )
    ]
    url = f"{NEARBY}?near=-9.1,38.7&category=overnight_parking"
    first = (await alice.get(url)).json()
    second = (await alice.get(url)).json()
    assert first[0]["services"]["power"] is True
    assert first[0]["services"]["toilets"] is False
    assert second == first
    assert len(source.calls) == 1


async def test_category_without_services_returns_null_services(alice, source) -> None:  # type: ignore[no-untyped-def]
    res = await alice.get(f"{NEARBY}?near=-9.1,38.7&category=fuel")
    assert res.status_code == 200, res.text
    [item] = res.json()
    assert "services" in item
    assert item["services"] is None
