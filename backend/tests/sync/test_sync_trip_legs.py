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
