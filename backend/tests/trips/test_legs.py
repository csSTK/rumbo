import json
import uuid
from pathlib import Path

import pytest
from sqlalchemy import select

from rumbo.integrations.routing import (
    RoutingError,
    RoutingNotConfiguredError,
    RoutingQuotaError,
)
from rumbo.trips.models import Place, RouteLeg, Stop, Trip
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.trips import _day, _leg, _place, _stop, _trip


async def _legs(actor, trip: str) -> list[dict]:  # type: ignore[no-untyped-def]
    r = await actor.get(f"/api/trips/{trip}/legs")
    assert r.status_code == 200, r.text
    return r.json()


async def _setup(make_actor, db_session, n=3, **trip_extra):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    t = await _trip(a, **trip_extra)
    d = await _day(a, t)
    place = await _place(db_session)
    stops = [await _stop(a, t, d["id"], place) for _ in range(n)]
    return a, t, d, place, stops, router


async def test_stops_create_legs_between_consecutive_stops(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="camper")
    legs = await _legs(a, t)
    assert [(leg["from_stop_id"], leg["to_stop_id"]) for leg in legs] == [
        (stops[0]["id"], stops[1]["id"]),
        (stops[1]["id"], stops[2]["id"]),
    ]
    assert all(leg["status"] == "computed" and leg["distance_m"] == 1000 for leg in legs)
    assert legs[0]["computed_at"] is not None and legs[0]["mode"] == "drive"
    assert len(router.calls) == 2 and router.calls[0][2] == "camper"


async def test_legs_across_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    d2 = await _day(a, t)
    s2 = await _stop(a, t, d2["id"], place)
    legs = await _legs(a, t)
    assert [(leg["from_stop_id"], leg["to_stop_id"]) for leg in legs] == [
        (stops[0]["id"], s2["id"])
    ]


async def test_moving_one_stop_recomputes_only_neighbouring_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=5, vehicle_profile="car")
    before = {(leg["from_stop_id"], leg["to_stop_id"]): leg for leg in await _legs(a, t)}
    router.calls.clear()
    # Move stop 1 to the end: pairs (0,1),(1,2) vanish; (0,2) and (4,1) are new; (2,3),(3,4) stay.
    r = await a.patch(f"/api/trips/{t}/stops/{stops[1]['id']}", {"position": 4})
    assert r.status_code == 200
    assert len(router.calls) == 2
    after = {(leg["from_stop_id"], leg["to_stop_id"]): leg for leg in await _legs(a, t)}
    keep = (stops[2]["id"], stops[3]["id"])
    assert after[keep]["version"] == before[keep]["version"]
    assert after[keep]["computed_at"] == before[keep]["computed_at"]
    ids = [s["id"] for s in stops]
    assert list(after) == [(ids[0], ids[2]), (ids[2], ids[3]), (ids[3], ids[4]), (ids[4], ids[1])]


async def test_deleting_stop_bridges_neighbours_and_drops_old_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    router.calls.clear()
    assert (await a.delete(f"/api/trips/{t}/stops/{stops[1]['id']}")).status_code == 204
    assert len(router.calls) == 1
    legs = await _legs(a, t)
    assert [(leg["from_stop_id"], leg["to_stop_id"]) for leg in legs] == [
        (stops[0]["id"], stops[2]["id"])
    ]
    rows = (
        await db_session.scalars(select(RouteLeg).where(RouteLeg.deleted_at.is_not(None)))
    ).all()
    assert len(rows) == 2


async def test_deleting_day_recomputes_across_the_gap(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    d2 = await _day(a, t)
    await _stop(a, t, d2["id"], place)
    d3 = await _day(a, t)
    s3 = await _stop(a, t, d3["id"], place)
    router.calls.clear()
    assert (await a.delete(f"/api/trips/{t}/days/{d2['id']}")).status_code == 204
    assert len(router.calls) == 1
    legs = await _legs(a, t)
    assert [(leg["from_stop_id"], leg["to_stop_id"]) for leg in legs] == [
        (stops[0]["id"], s3["id"])
    ]


async def test_reordering_days_recomputes_boundary_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    d2 = await _day(a, t)
    s2 = await _stop(a, t, d2["id"], place)
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}/days/{d2['id']}", {"position": 0})
    assert r.status_code == 200
    legs = await _legs(a, t)
    assert [(leg["from_stop_id"], leg["to_stop_id"]) for leg in legs] == [
        (s2["id"], stops[0]["id"])
    ]
    assert len(router.calls) == 1


async def test_changing_place_recomputes_touching_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    other = Place(name="Faro", location=(-7.9, 37.0), country_code="PT", timezone="Europe/Lisbon")
    db_session.add(other)
    await db_session.commit()
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}/stops/{stops[1]['id']}", {"place_id": str(other.id)})
    assert r.status_code == 200
    assert len(router.calls) == 2
    assert all(leg["status"] == "computed" for leg in await _legs(a, t))


async def test_unchanged_edit_makes_no_router_calls(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}/stops/{stops[1]['id']}", {"notes": "hi"})
    assert r.status_code == 200
    assert router.calls == []


async def test_routing_failures_do_not_fail_stop_writes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    for error in (RoutingNotConfiguredError("x"), RoutingQuotaError("x"), RoutingError("x")):
        a, t, d, place, stops, router = await _setup(
            make_actor, db_session, n=1, vehicle_profile="car"
        )
        router.error = error
        s2 = await _stop(a, t, d["id"], place)
        legs = await _legs(a, t)
        assert len(legs) == 1
        assert legs[0]["status"] == "uncomputed"
        assert legs[0]["distance_m"] is None and legs[0]["to_stop_id"] == s2["id"]


async def test_unroutable_pair_is_uncomputed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    router.unroutable = True
    await _stop(a, t, d["id"], place)
    assert (await _legs(a, t))[0]["status"] == "uncomputed"


async def test_recompute_endpoint_fills_missing_legs_only(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    router.error = RoutingError("x")
    await _stop(a, t, d["id"], place)
    router.error = None
    router.calls.clear()
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert r.status_code == 200
    assert [leg["status"] for leg in r.json()] == ["computed"]
    assert len(router.calls) == 1
    await a.post(f"/api/trips/{t}/legs/recompute")
    assert len(router.calls) == 1


async def test_trip_without_vehicle_profile_has_no_drive_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session)
    assert router.calls == []
    legs = await _legs(a, t)
    assert len(legs) == 2 and all(leg["status"] == "not_applicable" for leg in legs)


async def test_viewer_reads_legs_but_cannot_recompute(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    viewer = await make_actor("v@example.com")
    _use(viewer, router)
    r = await a.invite(t, "v@example.com", "viewer")
    assert r.status_code == 201
    router.calls.clear()
    assert len(await _legs(viewer, t)) == 2
    assert (await viewer.post(f"/api/trips/{t}/legs/recompute")).status_code == 403
    assert router.calls == []


async def test_outsider_gets_404_on_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, *_ = await _setup(make_actor, db_session, vehicle_profile="car")
    b = await make_actor("b@example.com")
    assert (await b.get(f"/api/trips/{t}/legs")).status_code == 404
    assert (await b.post(f"/api/trips/{t}/legs/recompute")).status_code == 404


async def test_leg_routed_for_a_place_that_changed_meanwhile_is_not_stored(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    other = Place(name="Faro", location=(-7.9, 37.0), country_code="PT", timezone="Europe/Lisbon")
    db_session.add(other)
    await db_session.commit()
    router.error = RoutingError("x")
    s2 = await _stop(a, t, d["id"], place)
    router.error = None
    original_route = router.route

    async def route_then_change_place(origin, destination, profile, **kw):  # type: ignore[no-untyped-def]
        result = await original_route(origin, destination, profile, **kw)
        stop = await db_session.get(Stop, uuid.UUID(s2["id"]))
        stop.place_id = other.id
        await db_session.commit()
        return result

    router.route = route_then_change_place  # type: ignore[method-assign]
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert r.status_code == 200
    assert [leg["status"] for leg in r.json()] == ["uncomputed"]


async def _recompute_with_trip_change(make_actor, db_session, change, **trip_extra):  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, **trip_extra)
    router.error = RoutingError("x")
    await _stop(a, t, d["id"], place)
    router.error = None
    original_route = router.route

    async def route_then_change_trip(origin, destination, profile, **kw):  # type: ignore[no-untyped-def]
        result = await original_route(origin, destination, profile, **kw)
        trip = await db_session.get(Trip, uuid.UUID(t))
        for name, value in change.items():
            setattr(trip, name, value)
        await db_session.commit()
        return result

    router.route = route_then_change_trip  # type: ignore[method-assign]
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert r.status_code == 200, r.text
    live = (await db_session.scalars(select(RouteLeg).where(RouteLeg.deleted_at.is_(None)))).all()
    return r.json(), live


async def test_leg_routed_with_an_old_vehicle_profile_is_not_stored(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    body, live = await _recompute_with_trip_change(
        make_actor, db_session, {"vehicle_profile": "camper"}, vehicle_profile="car"
    )
    assert live == []
    assert [leg["status"] for leg in body] == ["uncomputed"]


async def test_leg_routed_with_an_old_camper_height_is_not_stored(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    body, live = await _recompute_with_trip_change(
        make_actor,
        db_session,
        {"vehicle_height_m": 3.4},
        vehicle_profile="camper",
        vehicle_height_m=3.0,
    )
    assert live == []
    assert [leg["status"] for leg in body] == ["uncomputed"]


async def test_stored_leg_lists_only_countries_with_tolls(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    cases = [
        (("DE", "AT", "IT"), ["AT", "IT"]),
        (("DE", "CH"), ["CH"]),
        (("ES", "PT"), ["ES", "PT"]),
        (("DE", "SE"), []),
    ]
    for countries, expected in cases:
        router.countries = countries
        await _stop(a, t, d["id"], place)
        legs = await _legs(a, t)
        assert legs[-1]["toll_countries"] == expected, countries


async def test_successful_route_clears_the_unroutable_cooldown(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from rumbo.trips import legs as legs_module

    legs_module._unroutable_until.clear()
    a, t, d, place, stops, router = await _setup(
        make_actor, db_session, n=1, vehicle_profile="camper"
    )
    router.unroutable = True
    await _stop(a, t, d["id"], place)  # the pair is remembered as unroutable
    assert legs_module._unroutable_until
    # The pair becomes routable: a successful route (here after dropping and re-setting the
    # profile, which routes without consulting the cooldown) clears its cooldown.
    router.unroutable = False
    assert (await a.patch(f"/api/trips/{t}", json={"vehicle_profile": None})).status_code == 200
    assert (await a.patch(f"/api/trips/{t}", json={"vehicle_profile": "camper"})).status_code == 200
    assert [leg["status"] for leg in await _legs(a, t)] == ["computed"]
    assert legs_module._unroutable_until == {}
    # Once the leg is gone and routing fails, a recompute must retry the pair, not skip it.
    assert (await a.patch(f"/api/trips/{t}", json={"vehicle_profile": None})).status_code == 200
    router.error = RoutingError("x")
    assert (await a.patch(f"/api/trips/{t}", json={"vehicle_profile": "camper"})).status_code == 200
    assert [leg["status"] for leg in await _legs(a, t)] == ["uncomputed"]
    router.error = None
    router.calls.clear()
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert [leg["status"] for leg in r.json()] == ["computed"]
    assert len(router.calls) == 1


async def test_viewer_403_on_recompute_does_not_consume_the_rate_limit(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from rumbo.common.ratelimit import RateLimiter

    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    viewer = await make_actor("v@example.com")
    _use(viewer, router)
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    a.app.state.recompute_limiter = RateLimiter(1, 60.0)
    for _ in range(3):
        assert (await viewer.post(f"/api/trips/{t}/legs/recompute")).status_code == 403
    # The single allowed recompute of the window is still available to the owner.
    assert (await a.post(f"/api/trips/{t}/legs/recompute")).status_code == 200
    assert (await a.post(f"/api/trips/{t}/legs/recompute")).status_code == 429


async def test_recompute_is_capped_per_call_and_reports_rest_as_uncomputed(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from rumbo.trips import legs as legs_module

    monkeypatch.setattr(legs_module, "MAX_RECOMPUTE_PER_CALL", 2)
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    router.error = RoutingError("x")
    for _ in range(4):
        await _stop(a, t, d["id"], place)
    router.error = None
    router.calls.clear()
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert r.status_code == 200
    assert len(router.calls) == 2
    assert [leg["status"] for leg in r.json()].count("uncomputed") == 2
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert len(router.calls) == 4
    assert all(leg["status"] == "computed" for leg in r.json())


async def test_unroutable_pairs_are_not_retried_during_cooldown(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from rumbo.trips import legs as legs_module

    legs_module._unroutable_until.clear()
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    router.unroutable = True
    await _stop(a, t, d["id"], place)  # write-time attempt, remembered as unroutable
    router.calls.clear()
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert [leg["status"] for leg in r.json()] == ["uncomputed"]
    assert router.calls == []
    # After the cooldown the pair is tried again.
    monkeypatch.setattr(legs_module, "_now", lambda: legs_module.time.monotonic() + 10**6)
    router.unroutable = False
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert len(router.calls) == 1
    assert [leg["status"] for leg in r.json()] == ["computed"]


async def test_recompute_is_rate_limited_per_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.trips.itinerary_router import RECOMPUTE_RATE_LIMIT

    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=2, vehicle_profile="car")
    other = await _trip(a, vehicle_profile="car")
    for _ in range(RECOMPUTE_RATE_LIMIT):
        assert (await a.post(f"/api/trips/{t}/legs/recompute")).status_code == 200
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert r.status_code == 429
    assert r.json()["code"] == "rate_limited"
    assert int(r.headers["Retry-After"]) > 0
    # Another trip is unaffected.
    assert (await a.post(f"/api/trips/{other}/legs/recompute")).status_code == 200


async def test_storing_failure_after_commit_does_not_fail_the_write(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from sqlalchemy.exc import OperationalError

    from rumbo.trips import legs as legs_module

    real_lock = legs_module.lock_trip

    async def boom(db, trip_id):  # type: ignore[no-untyped-def]
        await real_lock(db, trip_id)  # the transaction is open when the store then fails
        raise OperationalError("SELECT", {}, Exception("connection lost"))

    with monkeypatch.context() as m:
        m.setattr(legs_module, "lock_trip", boom)
        a, t, d, place, stops, router = await _setup(
            make_actor, db_session, vehicle_profile="camper"
        )
    # The stop writes returned 201 inside _setup; the legs were never stored.
    legs = await _legs(a, t)
    assert [leg["status"] for leg in legs] == ["uncomputed", "uncomputed"]


async def test_vehicle_profile_change_recomputes_all_legs_car_to_camper(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    assert [c[2] for c in router.calls] == ["car", "car"]
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}", json={"vehicle_profile": "camper"})
    assert r.status_code == 200, r.text
    assert [c[2] for c in router.calls] == ["camper", "camper"]
    legs = await _legs(a, t)
    assert [leg["status"] for leg in legs] == ["computed", "computed"]
    live = (await db_session.scalars(select(RouteLeg).where(RouteLeg.deleted_at.is_(None)))).all()
    assert len(live) == 2
    total = (await db_session.scalars(select(RouteLeg))).all()
    assert len(total) == 4  # old car legs soft-deleted


async def test_vehicle_profile_change_null_to_car_computes_legs(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, d, place, stops, router = await _setup(make_actor, db_session)
    assert router.calls == []
    r = await a.patch(f"/api/trips/{t}", json={"vehicle_profile": "car"})
    assert r.status_code == 200, r.text
    assert [c[2] for c in router.calls] == ["car", "car"]
    assert [leg["status"] for leg in await _legs(a, t)] == ["computed", "computed"]


async def test_vehicle_profile_to_null_drops_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}", json={"vehicle_profile": None})
    assert r.status_code == 200, r.text
    assert router.calls == []
    assert [leg["status"] for leg in await _legs(a, t)] == ["not_applicable"] * 2


async def test_other_trip_edit_keeps_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}", json={"title": "Renamed", "vehicle_profile": "car"})
    assert r.status_code == 200, r.text
    assert router.calls == []


async def test_city_trip_legs_are_routed_on_foot_ignoring_vehicle_profile(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, d, place, stops, router = await _setup(
        make_actor, db_session, travel_style="city_trip", vehicle_profile="car"
    )
    assert [c[2] for c in router.calls] == ["foot", "foot"]
    legs = await _legs(a, t)
    assert [leg["status"] for leg in legs] == ["computed", "computed"]
    assert all(leg["mode"] == "walk" and leg["toll_countries"] == [] for leg in legs)


async def test_city_trip_without_vehicle_profile_still_gets_walking_legs(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, d, place, stops, router = await _setup(make_actor, db_session, travel_style="city_trip")
    assert [c[2] for c in router.calls] == ["foot", "foot"]


async def test_road_trip_legs_stay_on_vehicle_profile(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    assert [c[2] for c in router.calls] == ["car", "car"]
    assert all(leg["mode"] == "drive" for leg in await _legs(a, t))


async def test_style_change_road_trip_to_city_trip_and_back_recomputes(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}", json={"travel_style": "city_trip"})
    assert r.status_code == 200, r.text
    assert [c[2] for c in router.calls] == ["foot", "foot"]
    assert all(leg["mode"] == "walk" for leg in await _legs(a, t))
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}", json={"travel_style": "road_trip"})
    assert r.status_code == 200, r.text
    assert [c[2] for c in router.calls] == ["car", "car"]
    assert all(leg["mode"] == "drive" for leg in await _legs(a, t))
    live = (await db_session.scalars(select(RouteLeg).where(RouteLeg.deleted_at.is_(None)))).all()
    assert len(live) == 2


async def test_style_change_between_vehicle_styles_keeps_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}", json={"travel_style": "backpacking"})
    assert r.status_code == 200, r.text
    assert router.calls == []


async def _two_stays(make_actor, db_session, **trip_extra):  # type: ignore[no-untyped-def]
    """Two stays (Lisbon, Porto) of one night each, one stop per day plus a second in Lisbon."""
    from tests.trips.stay_helpers import _cached, _stay

    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-01", **trip_extra)
    lisbon, porto = await _cached(db_session, "Lisboa"), await _cached(db_session, "Porto")
    await _stay(a, t, lisbon, 2)
    await _stay(a, t, porto, 2)
    r = await a.get(f"/api/trips/{t}/days")
    days = r.json()
    place = await _place(db_session)
    stops = [await _stop(a, t, d["id"], place) for d in (days[0], days[1], days[2], days[3])]
    return a, t, stops, router


async def test_city_trip_transfer_between_stays_is_not_routed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, stops, router = await _two_stays(make_actor, db_session, travel_style="city_trip")
    legs = await _legs(a, t)
    by_pair = {(x["from_stop_id"], x["to_stop_id"]): x for x in legs}
    transfer = by_pair[(stops[1]["id"], stops[2]["id"])]
    assert transfer["status"] == "not_applicable" and transfer["distance_m"] is None
    assert by_pair[(stops[0]["id"], stops[1]["id"])]["status"] == "computed"
    assert by_pair[(stops[2]["id"], stops[3]["id"])]["status"] == "computed"
    assert len(router.calls) == 2 and all(c[2] == "foot" for c in router.calls)
    rows = (await db_session.scalars(select(RouteLeg).where(RouteLeg.deleted_at.is_(None)))).all()
    assert len(rows) == 2

    # The recompute endpoint does not route the transfer either.
    router.calls.clear()
    r = await a.post(f"/api/trips/{t}/legs/recompute", {})
    assert r.status_code == 200 and router.calls == []


async def test_list_reports_transfer_as_not_applicable_even_with_leftover_leg_row(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, stops, router = await _two_stays(make_actor, db_session, travel_style="city_trip")
    # A leftover row for a transfer pair (e.g. written before the stays change): 300 km walk.
    db_session.add(_leg(t, stops[1], stops[2], 300))
    await db_session.commit()
    by_pair = {(x["from_stop_id"], x["to_stop_id"]): x for x in await _legs(a, t)}
    transfer = by_pair[(stops[1]["id"], stops[2]["id"])]
    assert transfer["status"] == "not_applicable"
    assert transfer["distance_m"] is None and transfer["geometry"] is None


async def test_recompute_retires_a_leftover_live_leg_of_a_transfer_pair(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, stops, router = await _two_stays(make_actor, db_session, travel_style="city_trip")
    db_session.add(_leg(t, stops[1], stops[2], 300))
    await db_session.commit()
    r = await a.post(f"/api/trips/{t}/legs/recompute", {})
    assert r.status_code == 200
    live = (await db_session.scalars(select(RouteLeg).where(RouteLeg.deleted_at.is_(None)))).all()
    assert {(x.from_stop_id, x.to_stop_id) for x in live} == {
        (uuid.UUID(stops[0]["id"]), uuid.UUID(stops[1]["id"])),
        (uuid.UUID(stops[2]["id"]), uuid.UUID(stops[3]["id"])),
    }


async def test_city_trip_pair_across_stay_and_no_stay_is_a_transfer(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from tests.trips.stay_helpers import _cached, _stay

    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-01", travel_style="city_trip")
    await _stay(a, t, await _cached(db_session), 1)
    loose = await _day(a, t)
    place = await _place(db_session)
    first = (await a.get(f"/api/trips/{t}/days")).json()[0]
    s1 = await _stop(a, t, first["id"], place)
    s2 = await _stop(a, t, loose["id"], place)
    (leg,) = await _legs(a, t)
    assert (leg["from_stop_id"], leg["to_stop_id"]) == (s1["id"], s2["id"])
    assert leg["status"] == "not_applicable" and router.calls == []


async def test_road_trip_pair_across_stays_still_routes_with_vehicle_profile(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, stops, router = await _two_stays(make_actor, db_session, vehicle_profile="car")
    legs = await _legs(a, t)
    assert [x["status"] for x in legs] == ["computed"] * 3
    assert [c[2] for c in router.calls] == ["car"] * 3


async def test_post_write_routing_is_capped_and_rest_stays_uncomputed(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from rumbo.trips import legs as legs_module

    monkeypatch.setattr(legs_module, "MAX_RECOMPUTE_PER_CALL", 2)
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    router.calls.clear()
    for _ in range(5):
        await _stop(a, t, d["id"], place)
    # A bulk write routes all new pairs at once: the cap applies (the per-write loop above
    # routes one pair each time, which holds without the cap too, so it is not asserted).
    pairs = await legs_module.consecutive_pairs(db_session, uuid.UUID(t))
    router.calls.clear()
    trip = await db_session.get(Trip, uuid.UUID(t))
    existing = await legs_module._live_legs(db_session, uuid.UUID(t))
    for leg in existing.values():
        await db_session.delete(leg)
    await db_session.flush()
    await legs_module.compute(db_session, trip, router, pairs)  # type: ignore[arg-type]
    assert len(router.calls) == 2
    # The rest stays uncomputed: exactly the 2 routed pairs have a live leg, the other 3 have none.
    assert len(pairs) == 5
    live = await legs_module._live_legs(db_session, uuid.UUID(t))
    assert len(live) == 2
    assert set(live) <= {p.key for p in pairs}
    assert len([p for p in pairs if p.key not in live]) == 3


async def test_recompute_502_routing_unavailable_on_provider_failure(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    router.error = RoutingError("x")
    await _stop(a, t, d["id"], place)
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert r.status_code == 502
    assert r.json()["code"] == "routing_unavailable"


async def test_recompute_keeps_partial_success_as_200(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, n=1, vehicle_profile="car")
    router.error = RoutingError("x")
    await _stop(a, t, d["id"], place)
    await _stop(a, t, d["id"], place)
    original = router.route
    state = {"n": 0}

    async def flaky(origin, destination, profile, **kw):  # type: ignore[no-untyped-def]
        state["n"] += 1
        router.error = RoutingError("x") if state["n"] == 1 else None
        return await original(origin, destination, profile, **kw)

    router.route = flaky  # type: ignore[method-assign]
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert r.status_code == 200
    assert sorted(leg["status"] for leg in r.json()) == ["computed", "uncomputed"]
    assert [leg["status"] for leg in await _legs(a, t)].count("computed") == 1


async def test_recompute_quota_and_unconfigured_keep_200(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    for error in (RoutingQuotaError("x"), RoutingNotConfiguredError("x")):
        a, t, d, place, stops, router = await _setup(
            make_actor, db_session, n=1, vehicle_profile="car"
        )
        router.error = error
        await _stop(a, t, d["id"], place)
        r = await a.post(f"/api/trips/{t}/legs/recompute")
        assert r.status_code == 200
        assert [leg["status"] for leg in r.json()] == ["uncomputed"]


async def test_camper_dimension_change_recomputes_all_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(
        make_actor, db_session, vehicle_profile="camper", vehicle_height_m=3.0
    )
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}", {"vehicle_height_m": 3.4})
    assert r.status_code == 200, r.text
    assert [c[2] for c in router.calls] == ["camper", "camper"]
    live = (await db_session.scalars(select(RouteLeg).where(RouteLeg.deleted_at.is_(None)))).all()
    assert len(live) == 2
    assert len((await db_session.scalars(select(RouteLeg))).all()) == 4


async def test_same_dimension_value_and_other_fields_keep_camper_legs(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, d, place, stops, router = await _setup(
        make_actor, db_session, vehicle_profile="camper", vehicle_height_m=3.0
    )
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}", {"title": "Renamed", "vehicle_height_m": 3.0})
    assert r.status_code == 200, r.text
    assert router.calls == []
    assert len((await db_session.scalars(select(RouteLeg))).all()) == 2


async def test_dimension_change_on_car_trip_keeps_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="car")
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}", {"vehicle_height_m": 3.4, "vehicle_weight_t": 3.5})
    assert r.status_code == 200, r.text
    assert router.calls == []
    assert len((await db_session.scalars(select(RouteLeg))).all()) == 2


# --- camper dimensions, unpaved metres and ferry flag (rumbo-02o.4) ---------------------------


DIMS = {
    "vehicle_height_m": 3.1,
    "vehicle_width_m": 2.3,
    "vehicle_length_m": 7.0,
    "vehicle_weight_t": 3.5,
}


async def test_camper_trip_routes_with_its_dimensions(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.integrations.routing import VehicleDimensions

    a, t, d, place, stops, router = await _setup(
        make_actor, db_session, vehicle_profile="camper", **DIMS
    )
    assert router.dimensions == [VehicleDimensions(3.1, 2.3, 7.0, 3.5)] * 2


async def test_car_and_city_trips_route_without_dimensions(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(
        make_actor, db_session, vehicle_profile="car", **DIMS
    )
    assert router.dimensions == [None, None]
    a, t, d, place, stops, router = await _setup(
        make_actor, db_session, travel_style="city_trip", **DIMS
    )
    assert router.calls and {c[2] for c in router.calls} == {"foot"}
    assert router.dimensions == [None, None]


async def test_camper_without_dimensions_routes_with_none(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, d, place, stops, router = await _setup(make_actor, db_session, vehicle_profile="camper")
    assert router.dimensions == [None, None]


async def test_leg_stores_unpaved_metres_and_ferry_flag(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    router = FakeRouter()
    router.unpaved_m, router.has_ferry = 1500, True
    _use(a, router)
    t = await _trip(a, vehicle_profile="camper")
    d = await _day(a, t)
    place = await _place(db_session)
    for _ in range(2):
        await _stop(a, t, d["id"], place)
    leg = (await _legs(a, t))[0]
    assert leg["unpaved_m"] == 1500 and leg["has_ferry"] is True


async def test_walking_leg_stores_null_unpaved_and_ferry(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    router = FakeRouter()
    router.unpaved_m, router.has_ferry = 1500, True
    _use(a, router)
    t = await _trip(a, travel_style="city_trip")
    d = await _day(a, t)
    place = await _place(db_session)
    for _ in range(2):
        await _stop(a, t, d["id"], place)
    leg = (await _legs(a, t))[0]
    assert leg["mode"] == "walk" and leg["unpaved_m"] is None and leg["has_ferry"] is None
    row = await db_session.scalar(select(RouteLeg))
    assert row is not None and row.unpaved_m is None and row.has_ferry is None


async def test_unroutable_pair_is_retried_after_a_dimension_change(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from rumbo.integrations.routing import VehicleDimensions
    from rumbo.trips import legs as legs_module

    legs_module._unroutable_until.clear()
    a, t, d, place, stops, router = await _setup(
        make_actor, db_session, n=1, vehicle_profile="camper", vehicle_height_m=3.5
    )
    router.unroutable = True
    await _stop(a, t, d["id"], place)  # cooled down as unroutable for height 3.5
    # Change the height while routing fails: no leg and no cooldown entry for the new height.
    router.unroutable = False
    router.error = RoutingError("x")
    assert (await a.patch(f"/api/trips/{t}", json={"vehicle_height_m": 2.9})).status_code == 200
    assert [leg["status"] for leg in await _legs(a, t)] == ["uncomputed"]
    router.error = None
    router.calls.clear()
    router.dimensions.clear()
    r = await a.post(f"/api/trips/{t}/legs/recompute")
    assert [leg["status"] for leg in r.json()] == ["computed"]
    assert router.dimensions == [VehicleDimensions(height_m=2.9)]
    # Without a change an unroutable pair stays cooled down.
    router.unroutable = True
    assert (await a.patch(f"/api/trips/{t}", json={"vehicle_height_m": 2.8})).status_code == 200
    router.unroutable = False
    router.calls.clear()
    await a.post(f"/api/trips/{t}/legs/recompute")
    assert router.calls == []


async def test_cooldown_key_differs_by_profile_and_dimensions() -> None:
    from rumbo.integrations.routing import VehicleDimensions
    from rumbo.trips import legs as legs_module
    from rumbo.trips.legs import Pair

    pair = Pair(None, None, (1.0, 2.0), (3.0, 4.0))
    car = legs_module._cooldown_key(pair, "car", None)
    camper = legs_module._cooldown_key(pair, "camper", VehicleDimensions(height_m=3.0))
    taller = legs_module._cooldown_key(pair, "camper", VehicleDimensions(height_m=3.5))
    assert len({car, camper, taller}) == 3
    assert camper == legs_module._cooldown_key(pair, "camper", VehicleDimensions(height_m=3.0))


# 20 km transfer rule on city trips

_REFERENCE = json.loads((Path(__file__).parent / "transfer_reference.json").read_text())


def test_transfer_reference_threshold_matches_constant() -> None:
    from rumbo.trips.legs import CITY_TRANSFER_KM

    assert _REFERENCE["threshold_km"] == CITY_TRANSFER_KM


@pytest.mark.parametrize("case", _REFERENCE["cases"], ids=lambda c: c["name"])
def test_is_transfer_matches_shared_reference(case: dict) -> None:  # type: ignore[type-arg]
    from rumbo.trips.legs import is_transfer

    stay_a = uuid.uuid4()
    b_stay = stay_a if case["same_stay"] else uuid.uuid4()
    assert (
        is_transfer(case["city"], tuple(case["from"]), tuple(case["to"]), stay_a, b_stay)
        is case["transfer"]
    )


async def _far_places(db_session, km_offsets_deg):  # type: ignore[no-untyped-def]
    ids = []
    for i, lon in enumerate(km_offsets_deg):
        p = Place(name=f"P{i}", location=(lon, 0.0), country_code="PT", timezone="Europe/Lisbon")
        db_session.add(p)
        await db_session.commit()
        ids.append(str(p.id))
    return ids


async def _two_stops_in_one_day(make_actor, db_session, lon_b, **trip_extra):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    t = await _trip(a, **trip_extra)
    d = await _day(a, t)
    p0, p1 = await _far_places(db_session, [0.0, lon_b])
    s0 = await _stop(a, t, d["id"], p0)
    s1 = await _stop(a, t, d["id"], p1)
    return a, t, [s0, s1], p0, p1, router


@pytest.mark.parametrize(("lon", "transfer"), [(0.17896, False), (0.18076, True)])
async def test_city_trip_pair_in_one_stay_is_walked_or_transfer_by_distance(  # type: ignore[no-untyped-def]
    make_actor, db_session, lon, transfer
) -> None:
    a, t, stops, _, _, router = await _two_stops_in_one_day(
        make_actor, db_session, lon, travel_style="city_trip"
    )
    (leg,) = await _legs(a, t)
    if transfer:
        assert leg["status"] == "not_applicable" and leg["distance_m"] is None
        assert router.calls == []
        rows = (await db_session.scalars(select(RouteLeg))).all()
        assert rows == []
        router.calls.clear()
        r = await a.post(f"/api/trips/{t}/legs/recompute", {})
        assert r.status_code == 200 and router.calls == []
    else:
        assert leg["status"] == "computed" and leg["mode"] == "walk"
        assert [c[2] for c in router.calls] == ["foot"]


async def test_city_trip_pair_across_stays_is_a_transfer_even_when_close(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, stops, router = await _two_stays(make_actor, db_session, travel_style="city_trip")
    # all stops share one place: the pair across the two stays is 0 km apart
    by_pair = {(x["from_stop_id"], x["to_stop_id"]): x for x in await _legs(a, t)}
    assert by_pair[(stops[1]["id"], stops[2]["id"])]["status"] == "not_applicable"


async def test_road_trip_pair_over_20_km_is_still_routed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, stops, _, _, router = await _two_stops_in_one_day(
        make_actor, db_session, 0.18076, vehicle_profile="car"
    )
    (leg,) = await _legs(a, t)
    assert leg["status"] == "computed" and leg["mode"] == "drive"
    assert [c[2] for c in router.calls] == ["car"]


async def test_moving_a_stop_across_the_threshold_flips_the_pair(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, stops, p0, p1, router = await _two_stops_in_one_day(
        make_actor, db_session, 0.0, travel_style="city_trip"
    )
    far, near = await _far_places(db_session, [0.18076, 0.1])
    (leg,) = await _legs(a, t)
    assert leg["status"] == "computed"
    assert (await db_session.scalars(select(RouteLeg).where(RouteLeg.deleted_at.is_(None)))).all()
    # Moving the second stop over 20 km away turns the pair into a transfer: the walk is dropped.
    router.calls.clear()
    r = await a.patch(f"/api/trips/{t}/stops/{stops[1]['id']}", {"place_id": far})
    assert r.status_code == 200, r.text
    assert router.calls == []
    (leg,) = await _legs(a, t)
    assert leg["status"] == "not_applicable"
    db_session.expire_all()
    live = (await db_session.scalars(select(RouteLeg).where(RouteLeg.deleted_at.is_(None)))).all()
    assert live == []
    assert len((await db_session.scalars(select(RouteLeg))).all()) == 1  # soft-deleted, kept
    # Moving it back routes the walk again.
    r = await a.patch(f"/api/trips/{t}/stops/{stops[1]['id']}", {"place_id": near})
    assert r.status_code == 200, r.text
    assert [c[2] for c in router.calls] == ["foot"]
    (leg,) = await _legs(a, t)
    assert leg["status"] == "computed"


async def test_compute_skips_cooled_down_pairs_before_applying_the_cap(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from rumbo.trips import legs as legs_module

    legs_module._unroutable_until.clear()
    monkeypatch.setattr(legs_module, "MAX_RECOMPUTE_PER_CALL", 2)
    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    t = await _trip(a, vehicle_profile="car")
    d = await _day(a, t)
    places = await _far_places(db_session, [0.0, 0.1, 0.2, 0.3])
    router.error = RoutingError("x")  # no legs are stored while the stops are written
    for place in places:
        await _stop(a, t, d["id"], place)
    router.error = None
    trip = await db_session.get(Trip, uuid.UUID(t))
    assert trip is not None
    pairs = await legs_module.consecutive_pairs(db_session, uuid.UUID(t))
    assert len(pairs) == 3
    cooled = pairs[0]
    profile = legs_module._profile(trip)
    assert profile is not None
    legs_module._remember_unroutable(cooled, profile, legs_module.routing_dimensions(trip))
    router.calls.clear()
    await legs_module.compute(db_session, trip, router, pairs)  # type: ignore[arg-type]
    # The cooled pair is never routed and does not take a slot from the routable ones.
    assert [c[0] for c in router.calls] == [pairs[1].origin, pairs[2].origin]
    live = await legs_module._live_legs(db_session, uuid.UUID(t))
    assert set(live) == {pairs[1].key, pairs[2].key}
    # The cooled pair stays uncomputed; after the cooldown it is routed again.
    monkeypatch.setattr(legs_module, "_now", lambda: legs_module.time.monotonic() + 10**6)
    router.calls.clear()
    await legs_module.compute(db_session, trip, router, [cooled])  # type: ignore[arg-type]
    assert [c[0] for c in router.calls] == [cooled.origin]
    assert cooled.key in await legs_module._live_legs(db_session, uuid.UUID(t))


async def test_invalidate_all_clears_the_cooldown_of_its_pairs(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from rumbo.trips import legs as legs_module

    legs_module._unroutable_until.clear()
    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    t = await _trip(a, vehicle_profile="car")
    d = await _day(a, t)
    places = await _far_places(db_session, [0.0, 0.1])
    router.error = RoutingError("x")
    for place in places:
        await _stop(a, t, d["id"], place)
    router.error = None
    trip = await db_session.get(Trip, uuid.UUID(t))
    assert trip is not None
    (pair,) = await legs_module.consecutive_pairs(db_session, uuid.UUID(t))
    profile = legs_module._profile(trip)
    assert profile is not None
    legs_module._remember_unroutable(pair, profile, legs_module.routing_dimensions(trip))
    assert legs_module._cooling_down(pair, trip)
    pairs = await legs_module.invalidate_all(db_session, uuid.UUID(t))
    assert pair.key in {p.key for p in pairs}
    assert not legs_module._cooling_down(pair, trip)


async def test_user_over_the_routing_limit_keeps_writes_but_not_legs(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from rumbo.config import get_settings

    monkeypatch.setenv("ROUTING_USER_DAILY_LIMIT", "2")
    get_settings.cache_clear()
    try:
        a, t, d, place, stops, router = await _setup(
            make_actor, db_session, n=4, vehicle_profile="car"
        )
        # Four stops make three legs; the user's limit of 2 routed legs leaves the last one out.
        assert len(router.calls) == 2
        assert [leg["status"] for leg in await _legs(a, t)] == [
            "computed",
            "computed",
            "uncomputed",
        ]
        # The write still succeeds above the limit and nothing more is routed for this user.
        await _stop(a, t, d["id"], place)
        assert len(router.calls) == 2
        r = await a.post(f"/api/trips/{t}/legs/recompute")
        assert r.status_code == 200
        assert len(router.calls) == 2
        # Another user is not affected by it.
        b = await make_actor("b@example.com")
        router_b = FakeRouter()
        _use(b, router_b)
        tb = await _trip(b, vehicle_profile="car")
        db_ = await _day(b, tb)
        place_b = await _place(db_session, "Sintra")
        for _ in range(2):
            await _stop(b, tb, db_["id"], place_b)
        assert [leg["status"] for leg in await _legs(b, tb)] == ["computed"]
        assert len(router_b.calls) == 1
    finally:
        monkeypatch.undo()
        get_settings.cache_clear()
