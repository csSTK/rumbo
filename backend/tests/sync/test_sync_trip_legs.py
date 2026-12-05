from sqlalchemy import select

from rumbo.trips.models import RouteLeg
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.sync import pull, push, seed, trip_change


async def test_pushed_vehicle_profile_change_recomputes_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    s = await seed(a)
    await push(a, trip_change(s["trip"], base=1, vehicle_profile="car"))
    assert [c[2] for c in router.calls] == ["car"]
    router.calls.clear()
    r = await push(a, trip_change(s["trip"], base=2, vehicle_profile="camper"))
    assert r.json()["results"][0]["status"] == "applied"
    assert [c[2] for c in router.calls] == ["camper"]
    legs = (await pull(a))["route_legs"]
    live = [leg for leg in legs if leg["deleted_at"] is None]
    assert len(live) == 1
    rows = (await db_session.scalars(select(RouteLeg))).all()
    assert len(rows) == 2 and sum(leg.deleted_at is None for leg in rows) == 1


async def test_pushed_style_change_to_city_trip_recomputes_legs_on_foot(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    s = await seed(a)
    await push(a, trip_change(s["trip"], base=1, vehicle_profile="car"))
    router.calls.clear()
    r = await push(
        a, trip_change(s["trip"], base=2, vehicle_profile="car", travel_style="city_trip")
    )
    assert r.json()["results"][0]["status"] == "applied"
    assert [c[2] for c in router.calls] == ["foot"]
    rows = (await db_session.scalars(select(RouteLeg))).all()
    live = [leg for leg in rows if leg.deleted_at is None]
    assert len(live) == 1 and live[0].mode == "walk" and len(rows) == 2


async def test_pushed_dimensions_are_applied_and_pulled_back(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    s = await seed(a)
    r = await push(
        a,
        trip_change(
            s["trip"],
            base=1,
            vehicle_profile="camper",
            vehicle_height_m=3.2,
            vehicle_width_m=2.3,
            vehicle_length_m=7.5,
            vehicle_weight_t=3.5,
        ),
    )
    assert r.json()["results"][0]["status"] == "applied"
    trip = next(t for t in (await pull(a))["trips"] if t["id"] == s["trip"])
    assert trip["vehicle_height_m"] == 3.2 and trip["vehicle_width_m"] == 2.3
    assert trip["vehicle_length_m"] == 7.5 and trip["vehicle_weight_t"] == 3.5


async def test_pushed_height_change_on_camper_recomputes_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    s = await seed(a)
    await push(a, trip_change(s["trip"], base=1, vehicle_profile="camper", vehicle_height_m=3.0))
    router.calls.clear()
    r = await push(
        a, trip_change(s["trip"], base=2, vehicle_profile="camper", vehicle_height_m=3.4)
    )
    assert r.json()["results"][0]["status"] == "applied"
    assert [c[2] for c in router.calls] == ["camper"]
    rows = (await db_session.scalars(select(RouteLeg))).all()
    assert len(rows) == 2 and sum(leg.deleted_at is None for leg in rows) == 1


async def test_pushed_title_or_car_dimension_change_keeps_legs(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    s = await seed(a)
    await push(a, trip_change(s["trip"], base=1, vehicle_profile="camper", vehicle_height_m=3.0))
    router.calls.clear()
    await push(
        a,
        trip_change(
            s["trip"], base=2, title="Renamed", vehicle_profile="camper", vehicle_height_m=3.0
        ),
    )
    assert router.calls == []
    await push(a, trip_change(s["trip"], base=3, vehicle_profile="car", vehicle_height_m=3.0))
    router.calls.clear()
    await push(a, trip_change(s["trip"], base=4, vehicle_profile="car", vehicle_height_m=3.6))
    assert router.calls == []


async def test_viewer_push_of_dimension_change_is_rejected(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    viewer = await make_actor("v@example.com")
    _use(a, FakeRouter())
    s = await seed(a)
    await push(a, trip_change(s["trip"], base=1, vehicle_profile="camper", vehicle_height_m=3.0))
    assert (await a.invite(s["trip"], "v@example.com", "viewer")).status_code == 201
    r = await push(
        viewer,
        trip_change(s["trip"], base=2, vehicle_profile="camper", vehicle_height_m=3.9),
    )
    assert r.json()["results"][0]["status"] != "applied"
    trip = next(t for t in (await pull(a))["trips"] if t["id"] == s["trip"])
    assert trip["vehicle_height_m"] == 3.0


async def test_pushed_out_of_range_dimension_is_not_applied(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    s = await seed(a)
    await push(a, trip_change(s["trip"], base=1, vehicle_profile="camper", vehicle_height_m=3.0))
    r = await push(a, trip_change(s["trip"], base=2, vehicle_profile="camper", vehicle_height_m=5))
    assert r.json()["results"][0]["status"] != "applied"
    trip = next(t for t in (await pull(a))["trips"] if t["id"] == s["trip"])
    assert trip["vehicle_height_m"] == 3.0


async def test_pull_skips_a_leftover_live_leg_of_a_transfer_pair(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from tests.helpers.trips import _leg
    from tests.trips.test_legs import _two_stays

    a, t, stops, _ = await _two_stays(make_actor, db_session, travel_style="city_trip")
    db_session.add(_leg(t, stops[1], stops[2], 300))
    await db_session.commit()
    pulled = [leg for leg in (await pull(a))["route_legs"] if leg["deleted_at"] is None]
    assert {(x["from_stop_id"], x["to_stop_id"]) for x in pulled} == {
        (stops[0]["id"], stops[1]["id"]),
        (stops[2]["id"], stops[3]["id"]),
    }
