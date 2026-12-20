"""POST /trips/{id}/days/{day}/overnight-suggestions with a fake PoiSource at the integration
boundary and stored legs with geometry."""

import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.ratelimit import RateLimiter
from rumbo.integrations.pois import (
    PoiCategory,
    PoiError,
    PoiRateLimitedError,
    PoiResult,
    PoiServices,
    get_poi_source,
)
from rumbo.trips.models import Day, Lodging, Place, RouteLeg, Stop, Trip

LAT = 45.0
LIMIT = 360  # 6 h
C = PoiCategory


class FakeSource:
    """Answers each category from `table`: (osm_id, dlon, dlat, name, services) relative to the
    searched point, or at an absolute position when `absolute` is set."""

    def __init__(self) -> None:
        self.calls: list[tuple[tuple[float, float], int, list[PoiCategory]]] = []
        self.table: dict[
            PoiCategory, list[tuple[str, float, float, str | None, PoiServices | None]]
        ] = {}
        self.error: Exception | None = None

    async def search_around(self, point, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        self.calls.append((point, radius_m, list(categories)))
        if self.error:
            raise self.error
        out: list[PoiResult] = []
        for cat in categories:
            for osm, dx, dy, name, services in self.table.get(cat, []):
                out.append(
                    PoiResult(
                        osm_id=f"node/{osm}-{round(point[0] * 100)}",
                        name=name,
                        longitude=point[0] + dx,
                        latitude=point[1] + dy,
                        category=cat,
                        services=services,
                    )
                )
        return out

    async def search_indoor(self, point, radius_m, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("not used by this test")

    async def search_bbox(self, bbox, categories, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("overnight suggestions search around points")

    async def search_along(self, line, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("overnight suggestions search around points")


@pytest.fixture
def source() -> FakeSource:
    return FakeSource()


@pytest.fixture
async def alice(make_actor, source: FakeSource):  # type: ignore[no-untyped-def]
    actor = await make_actor("alice@example.com")
    actor.app.dependency_overrides[get_poi_source] = lambda: source
    return actor


async def _place(db: AsyncSession, name: str, lon: float) -> Place:
    p = Place(name=name, location=(lon, LAT), country_code="FR", timezone="Europe/Paris")
    db.add(p)
    await db.flush()
    return p


async def _setup(  # type: ignore[no-untyped-def]
    actor,
    db: AsyncSession,
    *,
    profile: str | None = "camper",
    style: str = "road_trip",
    minutes: tuple[int, ...] = (390, 390),
    geometry: bool = True,
    limit: int | None = LIMIT,
):
    """A trip with one day whose stops lie 6 degrees of longitude apart (a leg each)."""
    body: dict[str, object] = {"title": "T", "travel_style": style}
    if style == "road_trip" and profile:
        body["vehicle_profile"] = profile
    if limit is not None:
        body["max_drive_minutes_per_day"] = limit
    trip = (await actor.post("/api/trips", body)).json()
    tid = uuid.UUID(trip["id"])
    day = Day(trip_id=tid, position=0)
    db.add(day)
    await db.flush()
    stops: list[Stop] = []
    for i in range(len(minutes) + 1):
        place = await _place(db, f"P{i}", 6.0 * i)
        stop = Stop(day_id=day.id, position=i, place_id=place.id)
        db.add(stop)
        stops.append(stop)
    await db.flush()
    for i, m in enumerate(minutes):
        db.add(
            RouteLeg(
                trip_id=tid,
                from_stop_id=stops[i].id,
                to_stop_id=stops[i + 1].id,
                mode="drive",
                distance_m=m * 1000,
                duration_s=m * 60,
                geometry=[(6.0 * i, LAT), (6.0 * (i + 1), LAT)] if geometry else None,
                computed_at=datetime.now(UTC),
            )
        )
    await db.flush()
    return trip["id"], day, stops


def _url(trip_id: str, day: Day | uuid.UUID) -> str:
    day_id = day.id if isinstance(day, Day) else day
    return f"/api/trips/{trip_id}/days/{day_id}/overnight-suggestions"


def _row(osm: str, dx: float, name: str | None = "X", services: PoiServices | None = None):  # type: ignore[no-untyped-def]
    return (osm, dx, 0.0, name, services)


def _fill(source: FakeSource) -> None:
    source.table = {
        C.OVERNIGHT_PARKING: [_row("p1", 0.05, "Far"), _row("p2", 0.01, "Near")],
        C.CAMPSITE: [_row("c1", 0.03, "Mid"), _row("c2", 0.02, "Fourth")],
        C.HOSTEL: [_row("h1", 0.01, "Hostel")],
        C.GUEST_HOUSE: [_row("g1", 0.01, "Guest house")],
    }


async def test_camper_day_of_13h_with_6h_limit_gets_two_nights(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    _fill(source)
    trip_id, day, stops = await _setup(alice, db_session)
    r = await alice.post(_url(trip_id, day))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["travel_style"] == "road_trip"
    assert body["limit_minutes"] == 360 and body["total_minutes"] == 780
    nights = body["nights"]
    assert [n["index"] for n in nights] == [1, 2]
    assert [n["drive_minutes"] for n in nights] == [324, 324]
    assert nights[0]["latitude"] == pytest.approx(LAT, abs=0.01)
    assert nights[0]["longitude"] == pytest.approx(324 / 390 * 6, abs=0.05)
    assert [n["stop_ids"] for n in nights] == [[str(stops[0].id)], [str(stops[1].id)]]
    assert body["last_part_minutes"] == 132
    assert body["last_part_stop_ids"] == [str(stops[2].id)]
    for n in nights:
        cands = n["candidates"]
        assert len(cands) == 3  # four found, at most three kept
        assert {c["category"] for c in cands} <= {"overnight_parking", "campsite"}
        assert [c["distance_m"] for c in cands] == sorted(c["distance_m"] for c in cands)
        assert [c["place"]["name"] for c in cands] == ["Near", "Fourth", "Mid"]
        assert all(c["has_charger_nearby"] is False for c in cands)
        assert uuid.UUID(cands[0]["place"]["id"])


async def test_equally_distant_camper_places_rank_by_services(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    rich = PoiServices(water=True, power=True, showers=True)
    poor = PoiServices(water=True)
    source.table = {
        C.OVERNIGHT_PARKING: [_row("a", 0.02, "Poor", poor), _row("b", 0.02, "Rich", rich)],
        C.CAMPSITE: [_row("c", 0.02, "None")],
    }
    trip_id, day, _ = await _setup(alice, db_session)
    r = await alice.post(_url(trip_id, day))
    names = [c["place"]["name"] for c in r.json()["nights"][0]["candidates"]]
    assert names == ["Rich", "Poor", "None"]


@pytest.mark.parametrize("profile", ["car", "motorbike", None])
async def test_car_trip_gets_hotels_hostels_guest_houses_campsites_in_category_order(  # type: ignore[no-untyped-def]
    alice, source, db_session, profile
) -> None:
    source.table = {
        C.CAMPSITE: [_row("c", 0.02, "Camp")],
        C.GUEST_HOUSE: [_row("g", 0.02, "Guest")],
        C.HOSTEL: [_row("h", 0.02, "Hostel")],
        C.HOTEL: [_row("ho", 0.02, "Hotel")],
        C.OVERNIGHT_PARKING: [_row("p", 0.0, "Parking")],
    }
    trip_id, day, _ = await _setup(alice, db_session, profile=profile)
    r = await alice.post(_url(trip_id, day))
    assert r.status_code == 200, r.text
    cands = r.json()["nights"][0]["candidates"]
    # equally distant: category order breaks the tie, and at most three are kept
    assert [c["category"] for c in cands] == ["hotel", "hostel", "guest_house"]
    searched = {cat for _, _, cats in source.calls for cat in cats}
    assert searched == {C.HOTEL, C.HOSTEL, C.GUEST_HOUSE, C.CAMPSITE}


async def test_ev_trip_ranks_a_candidate_with_a_charger_within_1km_first(  # type: ignore[no-untyped-def]
    alice, source, db_session
) -> None:
    source.table = {
        C.HOSTEL: [_row("near", 0.01, "Near"), _row("far", 0.04, "Far")],
        # 0.0005 degrees of longitude (~40 m) from "Far", ~3 km from "Near".
        C.CHARGING: [_row("ch", 0.0405, "Charger")],
    }
    trip_id, day, _ = await _setup(alice, db_session, profile="ev")
    r = await alice.post(_url(trip_id, day))
    assert r.status_code == 200, r.text
    cands = r.json()["nights"][0]["candidates"]
    assert [(c["place"]["name"], c["has_charger_nearby"]) for c in cands] == [
        ("Far", True),
        ("Near", False),
    ]
    assert cands[0]["distance_m"] > cands[1]["distance_m"]
    # One charging search per cut point (two nights).
    assert sum(1 for _, _, cats in source.calls if cats == [C.CHARGING]) == 2


async def test_fewer_than_three_results_search_25km_and_repeat_is_cached(  # type: ignore[no-untyped-def]
    alice, source, db_session
) -> None:
    source.table = {C.HOSTEL: [_row("h", 0.02, "Hostel")], C.CAMPSITE: [_row("c", 0.03, "Camp")]}
    trip_id, day, _ = await _setup(alice, db_session, profile="car")
    assert (await alice.post(_url(trip_id, day))).status_code == 200
    radii = {radius for _, radius, _ in source.calls}
    assert radii == {10_000, 25_000}
    calls = len(source.calls)
    r = await alice.post(_url(trip_id, day))
    assert r.status_code == 200
    assert len(source.calls) == calls


async def test_three_results_at_10km_do_not_search_further(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    _fill(source)
    trip_id, day, _ = await _setup(alice, db_session)
    await alice.post(_url(trip_id, day))
    assert {radius for _, radius, _ in source.calls} == {10_000}


async def test_viewer_is_403_and_foreign_trip_or_day_is_404(  # type: ignore[no-untyped-def]
    make_actor, alice, source, db_session
) -> None:
    trip_id, day, _ = await _setup(alice, db_session)
    other_trip, other_day, _ = await _setup(alice, db_session)
    await alice.invite(trip_id, "v@example.com", "viewer")
    v = await make_actor("v@example.com")
    v.app.dependency_overrides[get_poi_source] = lambda: source
    assert (await v.post(_url(trip_id, day))).status_code == 403
    bob = await make_actor("bob@example.com")
    bob.app.dependency_overrides[get_poi_source] = lambda: source
    assert (await bob.post(_url(trip_id, day))).status_code == 404
    assert (await alice.post(_url(trip_id, other_day))).status_code == 404
    assert (await alice.post(_url(trip_id, uuid.uuid4()))).status_code == 404
    assert source.calls == []
    del other_trip


async def test_no_session_is_401(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, day, _ = await _setup(alice, db_session)
    alice.client.cookies.clear()
    r = await alice.client.post(_url(trip_id, day))
    assert r.status_code == 401


async def test_city_trip_and_backpacking_are_not_road_trips(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    for style in ("city_trip", "backpacking"):
        trip_id, day, _ = await _setup(alice, db_session, style=style)
        r = await alice.post(_url(trip_id, day))
        assert r.status_code == 422 and r.json()["code"] == "not_road_trip"
    assert source.calls == []


async def test_day_within_limit_is_422(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, day, _ = await _setup(alice, db_session, minutes=(200, 150))
    r = await alice.post(_url(trip_id, day))
    assert r.status_code == 422 and r.json()["code"] == "within_limit"
    assert source.calls == []


async def test_leg_without_geometry_is_422_no_route(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, day, _ = await _setup(alice, db_session, geometry=False)
    r = await alice.post(_url(trip_id, day))
    assert r.status_code == 422 and r.json()["code"] == "no_route"
    assert source.calls == []


async def test_more_than_five_nights_is_422(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    # 6 h limit: 324 min per part; 7 x 324 + 360 = 2628 min needs 7 cuts.
    trip_id, day, _ = await _setup(alice, db_session, minutes=(1314, 1314), limit=LIMIT)
    r = await alice.post(_url(trip_id, day))
    assert r.status_code == 422 and r.json()["code"] == "too_many_nights"
    assert source.calls == []


async def test_request_limit_is_429_with_retry_after_even_for_cached_requests(  # type: ignore[no-untyped-def]
    alice, source, db_session
) -> None:
    _fill(source)
    alice.app.state.overnight_limiter = RateLimiter(1, 60)
    trip_id, day, _ = await _setup(alice, db_session)
    assert (await alice.post(_url(trip_id, day))).status_code == 200
    r = await alice.post(_url(trip_id, day))  # all answers cached: no search budget needed
    assert r.status_code == 429
    assert r.headers["retry-after"] == "60" and r.json()["code"] == "rate_limited"


async def test_old_explicit_request_limit_of_10_still_allows_a_request(  # type: ignore[no-untyped-def]
    alice, source, db_session
) -> None:
    _fill(source)
    alice.app.state.overnight_limiter = RateLimiter(10, 60)  # an operator's old .env value
    trip_id, day, _ = await _setup(alice, db_session)
    assert (await alice.post(_url(trip_id, day))).status_code == 200


async def test_budget_counts_provider_calls_and_stops_before_exceeding_it(  # type: ignore[no-untyped-def]
    alice, source, db_session
) -> None:
    _fill(source)  # camper, two nights, 3 results at 10 km: 2 uncached searches per night
    alice.app.state.overnight_search_limiter = RateLimiter(3, 60)
    trip_id, day, _ = await _setup(alice, db_session)
    r = await alice.post(_url(trip_id, day))
    assert r.status_code == 429
    assert r.headers["retry-after"] == "60" and r.json()["code"] == "rate_limited"
    assert len(source.calls) == 3  # never more provider calls than the budget
    # The answers already fetched stay cached: with a fresh budget the retry needs one call.
    alice.app.state.overnight_search_limiter = RateLimiter(3, 60)
    r = await alice.post(_url(trip_id, day))
    assert r.status_code == 200
    assert len(source.calls) == 4


async def test_cached_answers_are_not_charged(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    _fill(source)
    alice.app.state.overnight_search_limiter = RateLimiter(4, 60)
    trip_id, day, _ = await _setup(alice, db_session)
    for _ in range(3):
        assert (await alice.post(_url(trip_id, day))).status_code == 200
    assert len(source.calls) == 4  # only the first request went to the provider


def test_default_budget_covers_one_worst_case_request() -> None:
    from rumbo.config import Settings
    from rumbo.planner.overnight_service import MAX_PROVIDER_CALLS_PER_REQUEST

    assert Settings().overnight_provider_search_limit >= MAX_PROVIDER_CALLS_PER_REQUEST == 45
    assert Settings().overnight_suggestions_rate_limit == 10


async def test_provider_failure_is_502_and_writes_no_places(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    _fill(source)
    trip_id, day, _ = await _setup(alice, db_session)
    source.error = PoiError("boom")
    assert (await alice.post(_url(trip_id, day))).status_code == 502
    count = await db_session.scalar(
        select(func.count()).select_from(Place).where(Place.category.is_not(None))
    )
    assert count == 0


async def test_provider_rate_limit_is_passed_through(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, day, _ = await _setup(alice, db_session)
    source.error = PoiRateLimitedError("busy", retry_after=42)
    r = await alice.post(_url(trip_id, day))
    assert r.status_code == 429 and r.headers["retry-after"] == "42"


async def _snapshot(db: AsyncSession) -> tuple[object, ...]:
    counts = [
        await db.scalar(select(func.count()).select_from(m)) for m in (Trip, Day, Stop, Lodging)
    ]
    versions = [
        (await db.execute(select(m.id, m.version).order_by(m.id))).all() for m in (Trip, Day, Stop)
    ]
    return (*counts, *versions)


async def test_the_call_writes_nothing_to_the_itinerary(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    _fill(source)
    trip_id, day, _ = await _setup(alice, db_session)
    await db_session.commit()
    before = await _snapshot(db_session)
    assert (await alice.post(_url(trip_id, day))).status_code == 200
    assert await _snapshot(db_session) == before


async def test_zero_second_leg_is_left_out_of_the_plan(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    _fill(source)
    trip_id, day, stops = await _setup(alice, db_session)
    place = await _place(db_session, "Same", 12.0)
    extra = Stop(day_id=day.id, position=3, place_id=place.id)
    db_session.add(extra)
    await db_session.flush()
    db_session.add(
        RouteLeg(
            trip_id=day.trip_id,
            from_stop_id=stops[2].id,
            to_stop_id=extra.id,
            mode="drive",
            distance_m=0,
            duration_s=0,
            geometry=None,
            computed_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    r = await alice.post(_url(trip_id, day))
    assert r.status_code == 200, r.text
    body = r.json()
    assert len(body["nights"]) == 2
    assert body["last_part_stop_ids"] == [str(stops[2].id), str(extra.id)]


async def test_search_limit_below_the_worst_case_logs_a_warning_once(  # type: ignore[no-untyped-def]
    alice, source, db_session, caplog
) -> None:
    from rumbo.config import Settings, get_settings

    _fill(source)
    alice.app.dependency_overrides[get_settings] = lambda: Settings(
        overnight_provider_search_limit=44  # type: ignore[call-arg]
    )
    trip_id, day, _ = await _setup(alice, db_session)
    with caplog.at_level("WARNING", logger="rumbo.planner.overnight_service"):
        for _ in range(2):
            assert (await alice.post(_url(trip_id, day))).status_code == 200
    warnings = [r for r in caplog.records if "OVERNIGHT_PROVIDER_SEARCH_LIMIT" in r.getMessage()]
    assert len(warnings) == 1
