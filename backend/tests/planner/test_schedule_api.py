from rumbo.integrations.routing import get_router
from tests.planner.test_api import _leg
from tests.trips.test_itinerary import _day, _place, _stop, _trip
from tests.trips.test_legs import FakeRouter


async def test_schedule_endpoint_returns_etas_and_day_issues(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2026-11-09", max_drive_minutes_per_day=60)
    place = await _place(db_session)
    d0, d1 = await _day(a, t), await _day(a, t)
    s0 = await _stop(a, t, d0["id"], place, duration_minutes=60)
    s1 = await _stop(a, t, d0["id"], place, duration_minutes=30)
    await _stop(a, t, d1["id"], place)
    db_session.add(_leg(t, s0, s1, km=100, minutes=120))
    await db_session.flush()
    r = await a.get(f"/api/trips/{t}/days/{d0['id']}/schedule")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["day_id"] == d0["id"]
    stops = body["stops"]
    assert [s["stop_id"] for s in stops] == [s0["id"], s1["id"]]
    assert stops[0]["arrival"] == "08:00:00" and stops[0]["departure"] == "09:00:00"
    assert stops[1]["arrival"] == "11:00:00" and stops[1]["departure"] == "11:30:00"
    assert not stops[1]["unknown"]
    assert body["issues"]
    assert {i["day_id"] for i in body["issues"]} == {d0["id"]}
    assert "drive_time_exceeded" in {i["code"] for i in body["issues"]}


async def test_schedule_unknown_without_leg(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    d = await _day(a, t)
    await _stop(a, t, d["id"], place)
    await _stop(a, t, d["id"], place)
    body = (await a.get(f"/api/trips/{t}/days/{d['id']}/schedule")).json()
    assert [s["unknown"] for s in body["stops"]] == [False, True]
    assert body["stops"][1]["arrival"] is None


async def test_schedule_access(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    viewer = await make_actor("v@example.com")
    b = await make_actor("b@example.com")
    t = await _trip(a)
    d = await _day(a, t)
    other = await _trip(a)
    od = await _day(a, other)
    assert (
        await a.post(f"/api/trips/{t}/members", {"email": "v@example.com", "role": "viewer"})
    ).status_code == 201
    url = f"/api/trips/{t}/days/{d['id']}/schedule"
    assert (await viewer.get(url)).status_code == 200
    assert (await b.get(url)).status_code == 404
    # a day of another trip is not found under this trip
    assert (await a.get(f"/api/trips/{t}/days/{od['id']}/schedule")).status_code == 404


async def test_schedule_changes_after_a_stop_move(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    router = FakeRouter()  # every leg: 600 s
    a.app.dependency_overrides[get_router] = lambda: router  # type: ignore[attr-defined]
    t = await _trip(a, vehicle_profile="car")
    place = await _place(db_session)
    d = await _day(a, t)
    stops = [await _stop(a, t, d["id"], place, duration_minutes=30) for _ in range(3)]
    url = f"/api/trips/{t}/days/{d['id']}/schedule"
    before = (await a.get(url)).json()["stops"]
    assert [s["stop_id"] for s in before] == [s["id"] for s in stops]
    assert before[2]["arrival"] == "09:20:00"
    r = await a.patch(f"/api/trips/{t}/stops/{stops[2]['id']}", {"position": 0})
    assert r.status_code == 200
    after = (await a.get(url)).json()["stops"]
    assert [s["stop_id"] for s in after] == [stops[2]["id"], stops[0]["id"], stops[1]["id"]]
    assert after[0]["arrival"] == "08:00:00"
    assert after[1]["arrival"] == "08:40:00"
    assert after != before
