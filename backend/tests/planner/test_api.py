from datetime import UTC, datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Day, Lodging, Place, RouteLeg
from tests.helpers.trips import _day, _leg, _place, _stop, _trip


async def test_feasibility_endpoint_reports_issues(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2026-11-09", max_drive_minutes_per_day=60)
    place = await _place(db_session)
    d0 = await _day(a, t)
    await _day(a, t)
    s0 = await _stop(a, t, d0["id"], place, kind="sight")
    s1 = await _stop(a, t, d0["id"], place, kind="sight")
    db_session.add(
        RouteLeg(
            trip_id=t,
            from_stop_id=s0["id"],
            to_stop_id=s1["id"],
            mode="drive",
            distance_m=100_000,
            duration_s=7200,
            computed_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    r = await a.get(f"/api/trips/{t}/feasibility")
    assert r.status_code == 200, r.text
    issues = r.json()
    assert {i["code"] for i in issues} == {"drive_time_exceeded", "no_overnight"}
    first = issues[0]
    assert set(first) == {"severity", "day_id", "stop_id", "code", "message", "params"}
    assert first["day_id"] == d0["id"]


async def test_feasibility_access(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    t = await _trip(a)
    assert (await a.get(f"/api/trips/{t}/feasibility")).json() == []
    assert (await b.get(f"/api/trips/{t}/feasibility")).status_code == 404


async def _custom_place(db: AsyncSession, **kw) -> Place:  # type: ignore[no-untyped-def]
    place = Place(
        **{
            "name": "Museu",
            "location": (-9.1, 38.7),
            "country_code": "PT",
            "timezone": "Europe/Lisbon",
            **kw,
        }
    )
    db.add(place)
    await db.flush()
    return place


async def test_viewer_can_read_feasibility(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    viewer = await make_actor("v@example.com")
    t = await _trip(a)
    r = await a.invite(t, "v@example.com", "viewer")
    assert r.status_code == 201
    assert (await viewer.get(f"/api/trips/{t}/feasibility")).status_code == 200


async def test_closed_and_budget_from_place_fields(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(
        a, start_date="2026-11-09", daily_budget_minor=5000, daily_budget_currency="EUR"
    )
    # Monday 20:00, place open Mo-Fr 09:00-17:00 and costing 60.00 EUR
    place = await _custom_place(
        db_session,
        opening_hours="Mo-Fr 09:00-17:00",
        price_hint_minor=6000,
        price_hint_currency="EUR",
    )
    d = await _day(a, t)
    s = await _stop(a, t, d["id"], str(place.id), planned_arrival="20:00:00")
    issues = {i["code"]: i for i in (await a.get(f"/api/trips/{t}/feasibility")).json()}
    assert set(issues) == {"closed", "budget"}
    assert issues["closed"]["stop_id"] == s["id"] and issues["closed"]["day_id"] == d["id"]
    assert issues["budget"]["day_id"] == d["id"]
    assert "Museu" in issues["closed"]["message"]


async def test_ev_range_from_trip_and_leg(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, vehicle_profile="ev", ev_range_km=200)
    place = await _place(db_session)
    d = await _day(a, t)
    s0 = await _stop(a, t, d["id"], place)
    s1 = await _stop(a, t, d["id"], place)
    db_session.add(_leg(t, s0, s1, km=250))
    await db_session.flush()
    issues = (await a.get(f"/api/trips/{t}/feasibility")).json()
    assert [(i["code"], i["stop_id"]) for i in issues] == [("ev_range", s1["id"])]


async def test_deleted_place_is_unresolved(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _custom_place(db_session)
    d = await _day(a, t)
    s = await _stop(a, t, d["id"], str(place.id))
    place.deleted_at = datetime.now(UTC)
    await db_session.flush()
    issues = (await a.get(f"/api/trips/{t}/feasibility")).json()
    assert [(i["code"], i["stop_id"]) for i in issues] == [("unresolved_place", s["id"])]


async def test_other_trips_do_not_leak(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    clean = await _trip(a, vehicle_profile="ev", ev_range_km=100, max_drive_minutes_per_day=10)
    other = await _trip(a, vehicle_profile="ev", ev_range_km=100, max_drive_minutes_per_day=10)
    place = await _place(db_session)
    d = await _day(a, other)
    s0 = await _stop(a, other, d["id"], place)
    s1 = await _stop(a, other, d["id"], place)
    db_session.add(_leg(other, s0, s1, km=500, minutes=600))
    await db_session.flush()
    assert (await a.get(f"/api/trips/{clean}/feasibility")).json() == []
    codes = {i["code"] for i in (await a.get(f"/api/trips/{other}/feasibility")).json()}
    assert {"ev_range", "drive_time_exceeded"} <= codes


async def test_lodging_covers_no_overnight_unless_deleted(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _custom_place(db_session)
    d0, d1, _d2 = [await _day(a, t) for _ in range(3)]
    lodging = Lodging(trip_id=t, place_id=place.id)
    db_session.add(lodging)
    await db_session.flush()

    async def warned() -> set[str]:
        r = await a.get(f"/api/trips/{t}/feasibility")
        return {i["day_id"] for i in r.json() if i["code"] == "no_overnight"}

    assert await warned() == {d0["id"], d1["id"]}
    for d in (d0, d1):
        (await db_session.get(Day, d["id"])).lodging_id = lodging.id  # type: ignore[union-attr]
    await db_session.flush()
    assert await warned() == set()
    lodging.deleted_at = datetime.now(UTC)
    await db_session.flush()
    assert await warned() == {d0["id"], d1["id"]}
