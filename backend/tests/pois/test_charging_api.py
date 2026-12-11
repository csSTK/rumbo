import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.pois import PoiCategory, PoiError, PoiResult, get_poi_source
from rumbo.pois.charging import MAX_TARGETS
from rumbo.trips.models import Day, Place, RouteLeg, Stop

# ~333 km due north along lon -8.
LONG = [(-8.0, 38.0), (-8.0, 39.0), (-8.0, 40.0), (-8.0, 41.0)]
# Longitude offsets of the fake chargers around any target; unsorted on purpose.
OFFSETS = [0.30, 0.10, 0.20, 0.05, 0.40, 0.15, 0.25]


class FakeSource:
    def __init__(self) -> None:
        self.calls: list[tuple[object, int, list[PoiCategory]]] = []
        self.error: Exception | None = None
        self.fail_on_call: int | None = None  # 1-based call number that raises PoiError

    async def search_around(self, point, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        self.calls.append((point, radius_m, list(categories)))
        if self.error:
            raise self.error
        if self.fail_on_call == len(self.calls):
            raise PoiError("later target")
        lon, lat = point
        return [
            PoiResult(
                osm_id=f"node/{round(lat * 100)}{i}",
                name=f"Charger {round(lat)} +{off}",
                longitude=-8.0 + off,
                latitude=lat,
                category=PoiCategory.CHARGING,
                details={"capacity": "4"},
            )
            for i, off in enumerate(OFFSETS)
        ]

    async def search_indoor(self, point, radius_m, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("not used by this test")

    async def search_bbox(self, bbox, categories, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("not used by this test")

    async def search_along(self, line, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("charging suggestions search around targets")


@pytest.fixture
def source() -> FakeSource:
    return FakeSource()


@pytest.fixture
async def alice(make_actor, source: FakeSource):  # type: ignore[no-untyped-def]
    actor = await make_actor("alice@example.com")
    actor.app.dependency_overrides[get_poi_source] = lambda: source
    return actor


async def _trip_with_leg(  # type: ignore[no-untyped-def]
    actor, db: AsyncSession, *, range_km=100, geometry=LONG, distance_m=333_000
):
    body = {"title": "T", "travel_style": "road_trip", "vehicle_profile": "ev"}
    if range_km is not None:
        body["ev_range_km"] = range_km
    trip = (await actor.post("/api/trips", body)).json()
    day = Day(trip_id=uuid.UUID(trip["id"]), position=0)
    db.add(day)
    await db.flush()
    place = Place(name="P", location=(-8.0, 38.0), country_code="PT", timezone="Europe/Lisbon")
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
        distance_m=distance_m,
        duration_s=3600,
        geometry=geometry,
        computed_at=datetime.now(UTC),
    )
    db.add(leg)
    await db.flush()
    return trip["id"], str(leg.id)


def _url(trip_id: str, leg_id: str, query: str = "") -> str:
    return f"/api/trips/{trip_id}/legs/{leg_id}/charging-suggestions{query}"


async def test_long_leg_gets_a_target_every_80_percent_of_range(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    r = await alice.get(_url(trip_id, leg_id))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["ev_range_km"] == 100
    targets = body["targets"]
    assert [t["distance_km"] for t in targets] == pytest.approx([80, 160, 240, 320], abs=1)
    # Targets lie on the line, ~0.72 degrees of latitude apart.
    assert [t["longitude"] for t in targets] == pytest.approx([-8.0] * 4)
    assert targets[0]["latitude"] == pytest.approx(38.72, abs=0.02)
    assert len(source.calls) == 4
    assert all(c[2] == [PoiCategory.CHARGING] for c in source.calls)


async def test_chargers_are_ranked_by_distance_from_the_line_and_capped_at_5(  # type: ignore[no-untyped-def]
    alice, source, db_session
) -> None:
    trip_id, leg_id = await _trip_with_leg(alice, db_session, range_km=300)
    r = await alice.get(_url(trip_id, leg_id))
    assert r.status_code == 200, r.text
    [target] = r.json()["targets"]
    chargers = target["chargers"]
    assert len(chargers) == 5
    dists = [c["distance_from_route_m"] for c in chargers]
    assert dists == sorted(dists) and dists[0] > 0
    assert [c["name"].split("+")[1] for c in chargers] == ["0.05", "0.1", "0.15", "0.2", "0.25"]
    assert chargers[0]["details"] == {"capacity": "4"}
    assert "external_ref" not in chargers[0]


async def test_radius_applies_to_each_target_search(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session, range_km=300)
    await alice.get(_url(trip_id, leg_id, "?radius_km=7"))
    assert source.calls[0][1] == 7000


async def test_chargers_are_stored_and_second_request_is_cached(  # type: ignore[no-untyped-def]
    alice, source, db_session
) -> None:
    trip_id, leg_id = await _trip_with_leg(alice, db_session, range_km=300)
    await alice.get(_url(trip_id, leg_id))
    await alice.get(_url(trip_id, leg_id))
    assert len(source.calls) == 1
    count = await db_session.scalar(
        select(func.count()).select_from(Place).where(Place.category == "charging")
    )
    assert count == len(OFFSETS)


@pytest.mark.parametrize(
    ("kwargs"),
    [
        {"range_km": None},
        {"range_km": 400},
        {"range_km": 333},
        {"range_km": 0},
        {"geometry": None},
    ],
)
async def test_unsuitable_legs_are_422_without_searching(  # type: ignore[no-untyped-def]
    alice, source, db_session, kwargs
) -> None:
    trip_id, leg_id = await _trip_with_leg(alice, db_session, **kwargs)
    assert (await alice.get(_url(trip_id, leg_id))).status_code == 422
    assert source.calls == []


async def test_viewer_may_ask_and_non_member_gets_404(
    make_actor, alice, source, db_session
) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    await alice.invite(trip_id, "v@example.com", "viewer")
    v = await make_actor("v@example.com")
    v.app.dependency_overrides[get_poi_source] = lambda: source
    assert (await v.get(_url(trip_id, leg_id))).status_code == 200
    bob = await make_actor("bob@example.com")
    bob.app.dependency_overrides[get_poi_source] = lambda: source
    source.calls.clear()
    assert (await bob.get(_url(trip_id, leg_id))).status_code == 404
    assert source.calls == []


async def test_unknown_leg_or_other_trips_leg_is_404(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    other, _ = await _trip_with_leg(alice, db_session)
    assert (await alice.get(_url(trip_id, str(uuid.uuid4())))).status_code == 404
    assert (await alice.get(_url(other, leg_id))).status_code == 404
    assert source.calls == []


async def test_provider_failure_is_502_and_writes_nothing(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    source.error = PoiError("boom")
    assert (await alice.get(_url(trip_id, leg_id))).status_code == 502
    count = await db_session.scalar(
        select(func.count()).select_from(Place).where(Place.category == "charging")
    )
    assert count == 0


async def test_tiny_range_on_a_long_leg_searches_at_most_the_cap(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session, range_km=1)
    r = await alice.get(_url(trip_id, leg_id))
    assert r.status_code == 200, r.text
    assert len(r.json()["targets"]) == MAX_TARGETS
    assert len(source.calls) <= MAX_TARGETS  # rounded points may share cache entries


async def test_leg_just_over_range_but_geometry_shorter_is_422(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    # distance_m says 335 km, the polyline is ~333.6 km: no target would fall on the line.
    trip_id, leg_id = await _trip_with_leg(alice, db_session, range_km=334, distance_m=335_000)
    assert (await alice.get(_url(trip_id, leg_id))).status_code == 422
    assert source.calls == []


async def test_failure_on_a_later_target_writes_nothing(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    source.fail_on_call = 2
    assert (await alice.get(_url(trip_id, leg_id))).status_code == 502
    assert len(source.calls) == 2
    count = await db_session.scalar(
        select(func.count()).select_from(Place).where(Place.category == "charging")
    )
    assert count == 0


async def test_provider_input_error_is_422(alice, source, db_session) -> None:  # type: ignore[no-untyped-def]
    # The adapter's own argument checks (radius, coordinate) reject bad input.
    trip_id, leg_id = await _trip_with_leg(alice, db_session)
    source.error = ValueError("invalid coordinate")
    assert (await alice.get(_url(trip_id, leg_id))).status_code == 422


async def test_internal_value_error_is_not_422(alice, db_session, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    # A ValueError from storing charger results is a bug, not bad input: it must escape the
    # router unmapped (an HTTPException 422 would hide it).
    trip_id, leg_id = await _trip_with_leg(alice, db_session)

    async def broken_upsert(session, results):  # type: ignore[no-untyped-def]
        raise ValueError("bug while storing chargers")

    monkeypatch.setattr("rumbo.pois.service.upsert_places", broken_upsert)
    with pytest.raises(ValueError, match="bug while storing chargers"):
        await alice.get(_url(trip_id, leg_id))
