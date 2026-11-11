from rumbo.planner import service
from rumbo.trips.models import Trip
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.trips import _place, _stop, _trip
from tests.trips.test_stays_api import _cached, _stay


async def test_city_trip_transfer_between_stays_adds_no_feasibility_issue(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    t = await _trip(a, start_date="2027-05-03", end_date="2027-05-03", travel_style="city_trip")
    await _stay(a, t, await _cached(db_session, "Lisboa"), 1)
    await _stay(a, t, await _cached(db_session, "Porto"), 1)
    days = (await a.get(f"/api/trips/{t}/days")).json()
    place = await _place(db_session)
    for d in days:
        await _stop(a, t, d["id"], place)
    trip = await db_session.get(Trip, __import__("uuid").UUID(t))
    issues = await service.check_trip(db_session, trip)
    assert [i.code for i in issues if i.code in ("day_overfull", "drive_time_exceeded")] == []
