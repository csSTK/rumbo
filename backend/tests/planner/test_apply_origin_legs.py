"""Bulk planner applies (draft, reflow, feasibility fix) also store the trip's origin legs."""

import uuid

from sqlalchemy import select

from rumbo.trips.models import RouteLeg, Trip
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.trips import _place, _trip
from tests.planner.test_reflow import _reflow, reflow_json, rs
from tests.planner.test_runs_api import _proposal, _run
from tests.trips.test_trip_destination_api import _cached


async def _origin_ends(db_session, trip: str) -> list[str]:  # type: ignore[no-untyped-def]
    rows = await db_session.scalars(
        select(RouteLeg.origin_end).where(
            RouteLeg.trip_id == trip,
            RouteLeg.deleted_at.is_(None),
            RouteLeg.origin_end.is_not(None),
        )
    )
    return sorted(rows)


async def test_draft_apply_stores_origin_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    home = await _cached(db_session, "Home")
    t = await _trip(a, vehicle_profile="car", origin_place_id=str(home.id))
    place = await _place(db_session)
    run = await _run(a, db_session, t, _proposal(place))
    _use(a, FakeRouter())
    r = await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/apply", {})
    assert r.status_code == 200, r.text
    assert await _origin_ends(db_session, t) == ["end", "start"]


async def test_reflow_apply_stores_origin_legs(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    from tests.planner.test_reflow import _setup

    a, t, day, stops = await _setup(make_actor, db_session)
    home = await _cached(db_session, "Home")
    assert (await a.patch(f"/api/trips/{t}", {"origin_place_id": str(home.id)})).status_code == 200
    run = await _reflow(
        a,
        db_session,
        llm,
        t,
        day,
        [reply_(reflow_json([rs("Old two", keep=1, kind="sleep"), rs("New cafe", kind="food")]))],
    )
    assert await _origin_ends(db_session, t) == []
    _use(a, FakeRouter())
    r = await a.post(f"/api/trips/{t}/planner-runs/{run.id}/apply", {})
    assert r.status_code == 200, r.text
    assert await _origin_ends(db_session, t) == ["end", "start"]


async def test_feasibility_fix_apply_stores_origin_legs(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    from tests.planner.test_fix import _propose, _setup

    a = await make_actor("a@example.com")
    t, d0, d1, s0, s1 = await _setup(a, db_session)
    home = await _cached(db_session, "Home")
    trip = await db_session.get(Trip, uuid.UUID(t))
    assert trip is not None
    trip.origin_place_id, trip.vehicle_profile = home.id, "car"  # keeps the seeded stop leg
    await db_session.flush()
    run = (await _propose(a, t, llm, [{"op": "move", "stop": 1, "day": 1, "position": 0}])).json()
    assert await _origin_ends(db_session, t) == []
    _use(a, FakeRouter())
    r = await a.post(f"/api/trips/{t}/planner-runs/{run['id']}/apply", {})
    assert r.status_code == 200, r.text
    assert await _origin_ends(db_session, t) == ["end", "start"]


from tests.helpers.llm import reply as reply_  # noqa: E402
