"""Budget hints return only named places, at most ten, nearest the anchor first, and share the
POI cache with /places/nearby at the same spot."""

from rumbo.integrations.pois import PoiCategory, PoiResult, get_poi_source
from rumbo.trips.models import Day
from tests.helpers.pois import _place, _setup, _stop


class CrowdedSource:
    """Answers every category with the same fixed results (filtered by category)."""

    def __init__(self, results: list[PoiResult]) -> None:
        self.results = results
        self.calls: list[PoiCategory] = []

    async def search_around(self, point, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        self.calls.append(categories[0])
        return [r for r in self.results if r.category == categories[0]]

    async def search_indoor(self, point, radius_m, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("not used by this test")

    async def search_bbox(self, bbox, categories, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("hints search around a point")

    async def search_along(self, line, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("hints search around a point")


def _url(trip_id: str, day: Day) -> str:
    return f"/api/trips/{trip_id}/days/{day.id}/hints"


def _hostel(i: str, lon: float, lat: float, name: str | None) -> PoiResult:
    return PoiResult(
        osm_id=f"node/h{i}",
        name=name,
        longitude=lon,
        latitude=lat,
        category=PoiCategory.HOSTEL,
        details={},
    )


async def test_unnamed_places_are_dropped(alice, db_session) -> None:  # type: ignore[no-untyped-def]
    # The unnamed ones are the nearest, so they would show first if they were kept.
    results = [_hostel(str(i), -7.0 + i * 0.01, 38.0, f"Hostel {i}") for i in range(3)]
    results += [_hostel(f"u{i}", -7.0, 38.0, None) for i in range(3)]
    alice.app.dependency_overrides[get_poi_source] = lambda: CrowdedSource(results)
    trip_id, d0, _ = await _setup(alice, db_session)
    await _stop(db_session, d0, 0, await _place(db_session, "A", -7.0, 38.0))
    body = (await alice.get(_url(trip_id, d0))).json()
    assert [o["name"] for o in body["options"]] == ["Hostel 0", "Hostel 1", "Hostel 2"]


async def test_at_most_ten_options_nearest_the_anchor(alice, db_session) -> None:  # type: ignore[no-untyped-def]
    # Twelve named hostels, the farthest ones added first so the list order is not distance order.
    results = [_hostel(str(i), -7.0 + (12 - i) * 0.01, 38.0, f"Hostel {i}") for i in range(12)]
    alice.app.dependency_overrides[get_poi_source] = lambda: CrowdedSource(results)
    trip_id, d0, _ = await _setup(alice, db_session)
    await _stop(db_session, d0, 0, await _place(db_session, "A", -7.0, 38.0))
    body = (await alice.get(_url(trip_id, d0))).json()
    names = [o["name"] for o in body["options"]]
    assert len(names) == 10
    assert names == [f"Hostel {i}" for i in range(11, 1, -1)]


async def test_nearest_uses_real_distance_at_high_latitude(alice, db_session) -> None:  # type: ignore[no-untyped-def]
    # At 60 N one degree of longitude is about half a degree of latitude: "East" (0.15 degrees
    # east, ~8 km) is nearer than "North" (0.1 degrees north, ~11 km), although the raw degree
    # difference says the opposite.
    results = [
        _hostel("n", 10.0, 60.1, "North"),
        _hostel("e", 10.15, 60.0, "East"),
    ]
    alice.app.dependency_overrides[get_poi_source] = lambda: CrowdedSource(results)
    trip_id, d0, _ = await _setup(alice, db_session)
    await _stop(db_session, d0, 0, await _place(db_session, "A", 10.0, 60.0))
    body = (await alice.get(_url(trip_id, d0))).json()
    assert [o["name"] for o in body["options"]] == ["East", "North"]


async def test_nearby_then_hints_at_same_spot_search_once(alice, db_session) -> None:  # type: ignore[no-untyped-def]
    source = CrowdedSource([_hostel("a", -7.0, 38.0, "Hostel Ana"), _hostel("u", -7.0, 38.0, None)])
    alice.app.dependency_overrides[get_poi_source] = lambda: source
    trip_id, d0, _ = await _setup(alice, db_session)
    await _stop(db_session, d0, 0, await _place(db_session, "A", -7.0, 38.0))
    nearby = await alice.get(
        "/api/places/nearby?near=-7.0,38.0&radius_km=5"
        "&category=hostel&category=guest_house&category=campsite"
    )
    assert nearby.status_code == 200, nearby.text
    assert len(nearby.json()) == 2  # /places/nearby keeps unnamed rows as before
    assert len(source.calls) == 3
    body = (await alice.get(_url(trip_id, d0))).json()
    assert len(source.calls) == 3  # answered from the shared cache entries
    assert [o["name"] for o in body["options"]] == ["Hostel Ana"]
