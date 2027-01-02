import json
import uuid

from sqlalchemy import select

from rumbo.integrations.routing import RoutingError
from rumbo.trips.models import RouteLeg
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.sync import pull, push
from tests.helpers.trips import _day, _place, _stop, _trip
from tests.trips.test_sharing import _share
from tests.trips.test_trip_destination_api import _cached


async def _legs(actor, trip: str) -> list[dict]:  # type: ignore[no-untyped-def]
    r = await actor.get(f"/api/trips/{trip}/legs")
    assert r.status_code == 200, r.text
    return r.json()


def _origin(legs: list[dict], end: str) -> dict:
    return next(leg for leg in legs if leg["origin_end"] == end)


async def _setup(make_actor, db_session, n=3, **extra):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    home = await _cached(db_session, "Home")
    t = await _trip(a, origin_place_id=str(home.id), **extra)
    d = await _day(a, t)
    place = await _place(db_session)
    stops = [await _stop(a, t, d["id"], place) for _ in range(n)]
    return a, t, d, place, stops, router, home


async def _live(db_session, trip: str) -> list[RouteLeg]:  # type: ignore[no-untyped-def]
    return list(
        await db_session.scalars(
            select(RouteLeg).where(RouteLeg.trip_id == trip, RouteLeg.deleted_at.is_(None))
        )
    )


async def test_road_trip_with_origin_stores_start_and_end_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="camper"
    )
    legs = await _legs(a, t)
    start, end = _origin(legs, "start"), _origin(legs, "end")
    assert start["from_stop_id"] is None and start["to_stop_id"] == stops[0]["id"]
    assert end["to_stop_id"] is None and end["from_stop_id"] == stops[-1]["id"]
    assert start["status"] == end["status"] == "computed"
    assert start["geometry"] and end["geometry"]
    assert len(legs) == 4
    live = await _live(db_session, t)
    assert sorted(leg.origin_end or "" for leg in live) == ["", "", "end", "start"]
    assert any(c[2] == "camper" and c[0] == (-9.14, 38.72) for c in router.calls)


async def test_removing_origin_soft_deletes_origin_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="car"
    )
    r = await a.patch(f"/api/trips/{t}", {"origin_place_id": None})
    assert r.status_code == 200
    assert [leg["origin_end"] for leg in await _legs(a, t)] == [None, None]
    assert [leg.origin_end for leg in await _live(db_session, t) if leg.origin_end] == []
    deleted = (
        await db_session.scalars(select(RouteLeg).where(RouteLeg.deleted_at.is_not(None)))
    ).all()
    assert {leg.origin_end for leg in deleted} == {"end", "start"}


async def test_setting_origin_later_computes_origin_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="car"
    )
    other = await _cached(db_session, "Elsewhere")
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}", {"origin_place_id": str(other.id)})
    assert r.status_code == 200
    assert len(router.calls) == 2  # replaced start and end only
    assert len([leg for leg in await _legs(a, t) if leg["status"] == "computed"]) == 4
    assert len([leg for leg in await _live(db_session, t) if leg.origin_end]) == 2


async def test_city_trip_with_origin_has_no_origin_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, travel_style="city_trip"
    )
    assert all(leg["origin_end"] is None for leg in await _legs(a, t))
    assert [leg for leg in await _live(db_session, t) if leg.origin_end] == []


async def test_trip_without_vehicle_profile_has_no_origin_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router, home = await _setup(make_actor, db_session)
    assert all(leg["origin_end"] is None for leg in await _legs(a, t))
    assert router.calls == []


async def test_changing_first_stop_recomputes_only_the_start_leg(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="car"
    )
    before = await _legs(a, t)
    end_before = _origin(before, "end")
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}/stops/{stops[1]['id']}", {"position": 0})
    assert r.status_code == 200
    after = await _legs(a, t)
    start, end = _origin(after, "start"), _origin(after, "end")
    assert start["to_stop_id"] == stops[1]["id"]
    assert end["version"] == end_before["version"]
    assert end["computed_at"] == end_before["computed_at"]
    origin_calls = [c for c in router.calls if c[0] == (-9.14, 38.72) or c[1] == (-9.14, 38.72)]
    assert len(origin_calls) == 1


async def test_never_two_live_origin_legs_per_end(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="car"
    )
    await a.patch(f"/api/trips/{t}/stops/{stops[2]['id']}", {"position": 0})
    await a.patch(f"/api/trips/{t}/stops/{stops[0]['id']}", {"position": 2})
    await a.post(f"/api/trips/{t}/legs/recompute")
    live = [leg.origin_end for leg in await _live(db_session, t) if leg.origin_end]
    assert sorted(live) == ["end", "start"]


async def test_recompute_fills_missing_origin_legs_after_outage(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    router = FakeRouter()
    router.error = RoutingError("down")
    _use(a, router)
    home = await _cached(db_session, "Home")
    t = await _trip(a, origin_place_id=str(home.id), vehicle_profile="car")
    d = await _day(a, t)
    await _stop(a, t, d["id"], await _place(db_session))
    legs = await _legs(a, t)
    assert {leg["status"] for leg in legs} == {"uncomputed"}
    assert sorted(leg["origin_end"] for leg in legs) == ["end", "start"]
    router.error = None
    legs = (await a.post(f"/api/trips/{t}/legs/recompute")).json()
    assert {leg["status"] for leg in legs} == {"computed"}


async def test_shared_page_excludes_origin_legs_unless_opted_in(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="car"
    )
    token = await _share(a, t)
    body = (await a.client.get(f"/api/shared/{token}")).json()
    legs = body["legs"]
    assert len(legs) == 2
    assert all(leg["from_stop_id"] and leg["to_stop_id"] for leg in legs)
    assert body["trip"]["origin"] is None and body["origin_legs"] == []
    assert "Home" not in json.dumps(body)
    r = await a.patch(f"/api/trips/{t}/share-link", {"include_origin": True})
    assert r.status_code == 200, r.text
    body = (await a.client.get(f"/api/shared/{token}")).json()
    assert len(body["legs"]) == 2
    assert body["trip"]["origin"] == {"name": "Home", "longitude": -9.14, "latitude": 38.72}
    assert sorted(leg["origin_end"] for leg in body["origin_legs"]) == ["end", "start"]


async def test_sync_pull_includes_origin_legs_and_push_is_read_only(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="car"
    )
    rows = [leg for leg in (await pull(a))["route_legs"] if leg["deleted_at"] is None]
    origin = [leg for leg in rows if leg["origin_end"]]
    assert sorted(leg["origin_end"] for leg in origin) == ["end", "start"]
    start = next(leg for leg in origin if leg["origin_end"] == "start")
    assert start["from_stop_id"] is None and start["to_stop_id"] == stops[0]["id"]
    r = await push(
        a,
        {
            "table": "route_legs",
            "id": start["id"],
            "base_version": start["version"],
            "data": {},
            "deleted": True,
        },
    )
    assert r.json()["results"][0]["status"] != "applied", r.text
    assert len([leg for leg in await _live(db_session, t) if leg.origin_end]) == 2


async def test_moving_origin_place_reroutes_both_origin_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.trips import legs

    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="car"
    )
    old_ids = {leg.id for leg in await _live(db_session, t) if leg.origin_end}
    assert len(old_ids) == 2
    home.location = (-8.0, 39.0)
    moved = await legs.on_place_moved(db_session, home.id)
    assert [len(pairs) for _, pairs in moved] == [2]
    trip, pairs = moved[0]
    await db_session.commit()
    deleted = await db_session.scalars(
        select(RouteLeg).where(RouteLeg.id.in_(old_ids), RouteLeg.deleted_at.is_not(None))
    )
    assert len(deleted.all()) == 2
    router.calls.clear()
    await legs.compute(db_session, trip, router, pairs)
    assert len(router.calls) == 2
    assert all((-8.0, 39.0) in (c[0], c[1]) for c in router.calls)
    live = [leg for leg in await _live(db_session, t) if leg.origin_end]
    assert sorted(leg.origin_end for leg in live) == ["end", "start"]
    assert not old_ids & {leg.id for leg in live}


async def test_moving_unrelated_place_keeps_origin_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.trips import legs

    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="car"
    )
    assert await legs.on_place_moved(db_session, uuid.UUID(str(place))) == []
    assert len([leg for leg in await _live(db_session, t) if leg.origin_end]) == 2


async def test_search_reviving_moved_origin_place_reroutes_origin_legs(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from datetime import UTC, datetime

    from rumbo.integrations.geocoding import GeocodedPlace, get_geocoder

    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="car"
    )
    old_ids = {leg.id for leg in await _live(db_session, t) if leg.origin_end}
    home.deleted_at = datetime.now(UTC)
    await db_session.commit()

    class _Geocoder:
        async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
            return [
                GeocodedPlace(
                    name="Home",
                    longitude=-8.0,
                    latitude=39.0,
                    address=None,
                    country_code="PT",
                    timezone="Europe/Lisbon",
                    category="city",
                    external_ref=home.external_ref,
                )
            ]

    a.app.dependency_overrides[get_geocoder] = lambda: _Geocoder()
    router.calls.clear()
    r = await a.get("/api/places/search?q=Home")
    assert r.status_code == 200, r.text
    db_session.expire_all()
    live = [leg for leg in await _live(db_session, t) if leg.origin_end]
    assert sorted(leg.origin_end for leg in live) == ["end", "start"]
    assert not old_ids & {leg.id for leg in live}
    assert len(router.calls) == 2
    assert all((-8.0, 39.0) in (c[0], c[1]) for c in router.calls)


async def test_search_reviving_origin_place_respects_the_users_routing_limit(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from datetime import UTC, datetime

    from rumbo.config import get_settings
    from rumbo.integrations.geocoding import GeocodedPlace, get_geocoder

    a, t, d, place, stops, router, home = await _setup(
        make_actor, db_session, vehicle_profile="car"
    )
    home.deleted_at = datetime.now(UTC)
    await db_session.commit()

    class _Geocoder:
        async def search(self, query, near=None, bbox=None, scope=None, lang=None):  # type: ignore[no-untyped-def]
            return [
                GeocodedPlace(
                    name="Home",
                    longitude=-8.0,
                    latitude=39.0,
                    address=None,
                    country_code="PT",
                    timezone="Europe/Lisbon",
                    category="city",
                    external_ref=home.external_ref,
                )
            ]

    a.app.dependency_overrides[get_geocoder] = lambda: _Geocoder()
    # The setup already routed this user's legs, so a limit of 1 is spent.
    monkeypatch.setenv("ROUTING_USER_DAILY_LIMIT", "1")
    get_settings.cache_clear()
    try:
        router.calls.clear()
        r = await a.get("/api/places/search?q=Home")
        assert r.status_code == 200, r.text
        assert router.calls == []
        db_session.expire_all()
        assert [leg for leg in await _live(db_session, t) if leg.origin_end] == []
    finally:
        monkeypatch.undo()
        get_settings.cache_clear()
