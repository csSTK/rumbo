from sqlalchemy import select

from rumbo.trips.models import RouteLeg
from tests.sync.test_sync_api import pull, push, seed, trip_change
from tests.trips.test_legs import FakeRouter, _use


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
