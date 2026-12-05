from rumbo.integrations.routing import get_router
from tests.helpers.routing import FakeRouter
from tests.helpers.trips import _day, _leg, _place, _stop, _trip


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
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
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


async def test_leftover_transfer_leg_is_ignored_by_schedule_and_feasibility(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    from rumbo.planner import service as planner_service
    from rumbo.planner.service import check_trip, day_schedule
    from rumbo.trips.models import Place, Trip

    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-01", travel_style="city_trip")
    near = await _place(db_session)
    far = Place(name="Faro", location=(-7.9, 37.0), country_code="PT", timezone="Europe/Lisbon")
    db_session.add(far)
    await db_session.commit()
    d = await _day(a, t)
    s0 = await _stop(a, t, d["id"], near)
    s1 = await _stop(a, t, d["id"], str(far.id))
    # ~250 km apart on one day: a transfer. A leftover live leg row for it (stored earlier).
    db_session.add(_leg(t, s0, s1, 250, minutes=45))
    await db_session.commit()
    trip = await db_session.get(Trip, t)
    assert trip is not None
    out = await day_schedule(db_session, trip, d["id"])
    assert out is not None and out.stops[1].unknown is True
    seen: list[list] = []  # type: ignore[type-arg]
    real = planner_service.f.run_checks

    def spy(trip_data, days, stops, legs, **kw):  # type: ignore[no-untyped-def]
        seen.append(list(legs))
        return real(trip_data, days, stops, legs, **kw)

    monkeypatch.setattr(planner_service.f, "run_checks", spy)
    await check_trip(db_session, trip)
    assert seen == [[]]
