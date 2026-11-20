from sqlalchemy import select

from rumbo.trips.models import RouteLeg
from tests.helpers.polls import shared_place
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.trips import _day, _trip
from tests.polls.test_api import _opt, _poll
from tests.trips.test_trip_destination_api import _cached


async def test_close_with_winner_stores_origin_legs(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    home = await _cached(db_session, "Home")
    t = await _trip(a, vehicle_profile="car", origin_place_id=str(home.id))
    day = await _day(a, t)
    ps = [await shared_place(db_session), await shared_place(db_session)]
    poll = await _poll(a, t, ps, day_id=day["id"])
    pu = f"/api/trips/{t}/polls/{poll['id']}"
    await a.post(f"{pu}/vote", {"option_id": _opt(poll, ps[0])})
    _use(a, FakeRouter())
    r = await a.post(f"{pu}/close", {"add_winner_to_day": True})
    assert r.status_code == 200, r.text
    ends = await db_session.scalars(
        select(RouteLeg.origin_end).where(
            RouteLeg.trip_id == t, RouteLeg.deleted_at.is_(None), RouteLeg.origin_end.is_not(None)
        )
    )
    assert sorted(ends) == ["end", "start"]
