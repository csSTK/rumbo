import uuid
from datetime import UTC, datetime

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.trips import itinerary_service
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import DayCreate, StopCreate
from rumbo.trips.models import Day, Place, Stop, Trip

NEW = {"title": "Portugal", "travel_style": "road_trip"}


async def _trip(actor, **extra) -> str:  # type: ignore[no-untyped-def]
    r = await actor.post("/api/trips", {**NEW, **extra})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _place(db: AsyncSession, name: str = "Cabo da Roca") -> str:
    place = Place(name=name, location=(-9.5, 38.78), country_code="PT", timezone="Europe/Lisbon")
    db.add(place)
    await db.commit()
    return str(place.id)


async def _day(actor, trip: str, **body) -> dict:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip}/days", body)
    assert r.status_code == 201, r.text
    return r.json()


async def _stop(actor, trip: str, day: str, place: str, **body) -> dict:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip}/days/{day}/stops", {"place_id": place, **body})
    assert r.status_code == 201, r.text
    return r.json()


async def _days(actor, trip: str) -> list[dict]:  # type: ignore[no-untyped-def]
    r = await actor.get(f"/api/trips/{trip}/days")
    assert r.status_code == 200, r.text
    return r.json()


def _order(items: list[dict]) -> list[str]:
    return [i["id"] for i in items]


def _contiguous(items: list[dict]) -> bool:
    return [i["position"] for i in items] == list(range(len(items)))


async def test_add_days_appends_and_inserts_at_position(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    d1 = await _day(a, t, title="One")
    d2 = await _day(a, t)
    d0 = await _day(a, t, position=0, notes="first")
    days = await _days(a, t)
    assert _order(days) == [d0["id"], d1["id"], d2["id"]]
    assert _contiguous(days)
    assert days[0]["notes"] == "first" and days[0]["stops"] == []


async def test_day_with_client_id_and_conflict(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    did = str(uuid.uuid4())
    assert (await _day(a, t, id=did))["id"] == did
    r = await a.post(f"/api/trips/{t}/days", {"id": did})
    assert r.status_code == 409


async def test_reorder_days_keeps_positions_contiguous(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    ids = [(await _day(a, t))["id"] for _ in range(4)]
    for target, new in ((3, [ids[1], ids[2], ids[3], ids[0]]),):
        r = await a.patch(f"/api/trips/{t}/days/{ids[0]}", {"position": target})
        assert r.status_code == 200, r.text
        days = await _days(a, t)
        assert _order(days) == new and _contiguous(days)
    r = await a.patch(f"/api/trips/{t}/days/{ids[0]}", {"position": 0})
    days = await _days(a, t)
    assert _order(days) == ids and _contiguous(days)
    # Out-of-range positions are clamped to the end.
    await a.patch(f"/api/trips/{t}/days/{ids[0]}", {"position": 99})
    days = await _days(a, t)
    assert days[-1]["id"] == ids[0] and _contiguous(days)


async def test_delete_day_soft_deletes_and_compacts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    d = [await _day(a, t) for _ in range(3)]
    s = await _stop(a, t, d[1]["id"], place)
    assert (await a.delete(f"/api/trips/{t}/days/{d[1]['id']}")).status_code == 204
    days = await _days(a, t)
    assert _order(days) == [d[0]["id"], d[2]["id"]] and _contiguous(days)
    row = (
        await db_session.execute(select(Day).where(Day.id == uuid.UUID(d[1]["id"])))
    ).scalar_one()
    await db_session.refresh(row)
    assert row.deleted_at is not None
    stop = (
        await db_session.execute(select(Stop).where(Stop.id == uuid.UUID(s["id"])))
    ).scalar_one()
    await db_session.refresh(stop)
    assert stop.deleted_at is not None
    assert (await a.delete(f"/api/trips/{t}/days/{d[1]['id']}")).status_code == 404


async def test_add_stops_append_and_insert(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    d = await _day(a, t)
    s1 = await _stop(a, t, d["id"], place, kind="sight", duration_minutes=30, notes="n")
    s2 = await _stop(a, t, d["id"], place)
    s0 = await _stop(a, t, d["id"], place, position=0, planned_arrival="09:00:00")
    assert s1["kind"] == "sight" and s1["source"] == "manual" and s1["version"] == 1
    stops = (await _days(a, t))[0]["stops"]
    assert _order(stops) == [s0["id"], s1["id"], s2["id"]] and _contiguous(stops)


async def test_stop_validation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    d = await _day(a, t)
    url = f"/api/trips/{t}/days/{d['id']}/stops"
    assert (await a.post(url, {"place_id": str(uuid.uuid4())})).status_code == 422
    for bad in (
        {"kind": "bogus"},
        {"duration_minutes": -1},
        {"position": -1},
        {"planned_arrival": "10:00:00", "planned_departure": "09:00:00"},
        {"surprise": 1},
    ):
        r = await a.post(url, {"place_id": place, **bad})
        assert r.status_code == 422, bad
    r = await a.post(f"/api/trips/{t}/days/{uuid.uuid4()}/stops", {"place_id": place})
    assert r.status_code == 404


async def test_reorder_stops_within_day(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    d = await _day(a, t)
    ids = [(await _stop(a, t, d["id"], place))["id"] for _ in range(4)]
    r = await a.patch(f"/api/trips/{t}/stops/{ids[3]}", {"position": 1})
    assert r.status_code == 200 and r.json()["position"] == 1
    stops = (await _days(a, t))[0]["stops"]
    assert _order(stops) == [ids[0], ids[3], ids[1], ids[2]] and _contiguous(stops)
    await a.patch(f"/api/trips/{t}/stops/{ids[0]}", {"position": 3})
    stops = (await _days(a, t))[0]["stops"]
    assert _order(stops) == [ids[3], ids[1], ids[2], ids[0]] and _contiguous(stops)


async def test_move_stop_across_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    d1, d2 = await _day(a, t), await _day(a, t)
    a_ids = [(await _stop(a, t, d1["id"], place))["id"] for _ in range(3)]
    b_ids = [(await _stop(a, t, d2["id"], place))["id"] for _ in range(2)]
    r = await a.patch(f"/api/trips/{t}/stops/{a_ids[0]}", {"day_id": d2["id"], "position": 1})
    assert r.status_code == 200 and r.json()["day_id"] == d2["id"]
    days = await _days(a, t)
    assert _order(days[0]["stops"]) == [a_ids[1], a_ids[2]] and _contiguous(days[0]["stops"])
    assert _order(days[1]["stops"]) == [b_ids[0], a_ids[0], b_ids[1]]
    assert _contiguous(days[1]["stops"])
    # Without a position the stop is appended to the target day.
    await a.patch(f"/api/trips/{t}/stops/{a_ids[1]}", {"day_id": d2["id"]})
    days = await _days(a, t)
    assert days[1]["stops"][-1]["id"] == a_ids[1] and _contiguous(days[1]["stops"])
    assert _contiguous(days[0]["stops"])


async def test_move_stop_to_day_of_other_trip_is_rejected(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t1, t2 = await _trip(a), await _trip(a)
    place = await _place(db_session)
    d1, d2 = await _day(a, t1), await _day(a, t2)
    s = await _stop(a, t1, d1["id"], place)
    r = await a.patch(f"/api/trips/{t1}/stops/{s['id']}", {"day_id": d2["id"]})
    assert r.status_code == 404


async def test_delete_stop_compacts_and_clears_overnight(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    d = await _day(a, t)
    ids = [(await _stop(a, t, d["id"], place))["id"] for _ in range(3)]
    r = await a.patch(f"/api/trips/{t}/days/{d['id']}", {"overnight_stop_id": ids[0]})
    assert r.status_code == 200 and r.json()["overnight_stop_id"] == ids[0]
    assert (await a.delete(f"/api/trips/{t}/stops/{ids[0]}")).status_code == 204
    day = (await _days(a, t))[0]
    assert _order(day["stops"]) == ids[1:] and _contiguous(day["stops"])
    assert day["overnight_stop_id"] is None
    assert (await a.delete(f"/api/trips/{t}/stops/{ids[0]}")).status_code == 404


async def test_overnight_stop_must_belong_to_the_day(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    d1, d2 = await _day(a, t), await _day(a, t)
    s1 = await _stop(a, t, d1["id"], place)
    s2 = await _stop(a, t, d2["id"], place)
    assert (
        await a.patch(f"/api/trips/{t}/days/{d1['id']}", {"overnight_stop_id": s2["id"]})
    ).status_code == 422
    assert (
        await a.patch(f"/api/trips/{t}/days/{d1['id']}", {"overnight_stop_id": str(uuid.uuid4())})
    ).status_code == 422
    ok = await a.patch(f"/api/trips/{t}/days/{d1['id']}", {"overnight_stop_id": s1["id"]})
    assert ok.status_code == 200
    # Moving the overnight stop away clears it.
    await a.patch(f"/api/trips/{t}/stops/{s1['id']}", {"day_id": d2["id"]})
    assert (await _days(a, t))[0]["overnight_stop_id"] is None
    # Explicit null clears too.
    await a.patch(f"/api/trips/{t}/days/{d2['id']}", {"overnight_stop_id": s2["id"]})
    r = await a.patch(f"/api/trips/{t}/days/{d2['id']}", {"overnight_stop_id": None})
    assert r.json()["overnight_stop_id"] is None


async def test_writes_bump_version(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    d = await _day(a, t)
    s = await _stop(a, t, d["id"], place)
    r = await a.patch(f"/api/trips/{t}/days/{d['id']}", {"title": "Day one"})
    assert r.json()["version"] == 2 and r.json()["title"] == "Day one"
    r = await a.patch(f"/api/trips/{t}/stops/{s['id']}", {"notes": "x", "duration_minutes": 20})
    assert r.json()["version"] == 2 and r.json()["notes"] == "x"
    # A stop that only shifts position is one write, one bump.
    s2 = await _stop(a, t, d["id"], place, position=0)
    stops = (await _days(a, t))[0]["stops"]
    shifted = next(x for x in stops if x["id"] == s["id"])
    assert shifted["position"] == 1 and shifted["version"] == 3
    assert s2["version"] == 1


async def test_roles_and_isolation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("o@example.com")
    viewer = await make_actor("v@example.com")
    editor = await make_actor("e@example.com")
    stranger = await make_actor("s@example.com")
    t = await _trip(owner)
    for email, role in (("v@example.com", "viewer"), ("e@example.com", "editor")):
        r = await owner.invite(t, email, role)
        assert r.status_code == 201
    place = await _place(db_session)
    d = await _day(owner, t)
    s = await _stop(owner, t, d["id"], place)
    assert (await viewer.get(f"/api/trips/{t}/days")).status_code == 200
    assert (await viewer.post(f"/api/trips/{t}/days", {})).status_code == 403
    assert (await viewer.patch(f"/api/trips/{t}/days/{d['id']}", {"title": "x"})).status_code == 403
    assert (await viewer.delete(f"/api/trips/{t}/days/{d['id']}")).status_code == 403
    assert (
        await viewer.post(f"/api/trips/{t}/days/{d['id']}/stops", {"place_id": place})
    ).status_code == 403
    assert (
        await viewer.patch(f"/api/trips/{t}/stops/{s['id']}", {"notes": "x"})
    ).status_code == 403
    assert (await viewer.delete(f"/api/trips/{t}/stops/{s['id']}")).status_code == 403
    assert (await stranger.get(f"/api/trips/{t}/days")).status_code == 404
    assert (await stranger.post(f"/api/trips/{t}/days", {})).status_code == 404
    assert (await editor.post(f"/api/trips/{t}/days", {})).status_code == 201


async def test_start_date_shift_moves_end_date_not_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-10")
    place = await _place(db_session)
    d = [await _day(a, t) for _ in range(3)]
    await _stop(a, t, d[0]["id"], place)
    before = await _days(a, t)
    r = await a.patch(f"/api/trips/{t}", {"start_date": "2027-06-01"})
    assert r.status_code == 200
    assert r.json()["start_date"] == "2027-06-01" and r.json()["end_date"] == "2027-06-10"
    assert await _days(a, t) == before
    # An explicit end_date wins over the shift.
    r = await a.patch(f"/api/trips/{t}", {"start_date": "2027-07-01", "end_date": "2027-07-03"})
    assert r.json()["end_date"] == "2027-07-03"
    # Setting a start date on an undated trip does not invent an end date.
    t2 = await _trip(a)
    r = await a.patch(f"/api/trips/{t2}", {"start_date": "2027-07-01"})
    assert r.json()["end_date"] is None


async def test_field_change_plus_move_bumps_version_once(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session)
    d1, d2 = await _day(a, t), await _day(a, t)
    s0 = await _stop(a, t, d1["id"], place)
    s1 = await _stop(a, t, d1["id"], place)
    # Reorder within a day together with a field change.
    r = await a.patch(f"/api/trips/{t}/stops/{s1['id']}", {"notes": "x", "position": 0})
    assert r.status_code == 200
    assert r.json()["version"] == s1["version"] + 1 and r.json()["notes"] == "x"
    # Cross-day move together with a field change (s0 was shifted by the reorder above).
    s0_version = next(x for x in (await _days(a, t))[0]["stops"] if x["id"] == s0["id"])["version"]
    r = await a.patch(
        f"/api/trips/{t}/stops/{s0['id']}",
        {"day_id": d2["id"], "position": 0, "notes": "y"},
    )
    assert r.status_code == 200
    assert r.json()["version"] == s0_version + 1 and r.json()["notes"] == "y"
    # Day title change together with a reorder.
    r = await a.patch(f"/api/trips/{t}/days/{d2['id']}", {"title": "x", "position": 0})
    assert r.status_code == 200
    assert r.json()["version"] == d2["version"] + 1 and r.json()["position"] == 0


async def test_stops_embed_place_details(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _place(db_session, "Cabo da Roca")
    d = await _day(a, t)
    created = await _stop(a, t, d["id"], place)
    expected = {
        "id": place,
        "name": "Cabo da Roca",
        "longitude": -9.5,
        "latitude": 38.78,
        "country_code": "PT",
    }
    assert created["place"] == expected
    assert (await _days(a, t))[0]["stops"][0]["place"] == expected
    moved = await a.patch(f"/api/trips/{t}/stops/{created['id']}", {"kind": "sight"})
    assert moved.status_code == 200 and moved.json()["place"] == expected


async def test_soft_deleted_place_is_rejected(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    d = await _day(a, t)
    live = await _place(db_session, "Live")
    gone = await _place(db_session, "Gone")
    s = await _stop(a, t, d["id"], live)
    place = await db_session.get(Place, uuid.UUID(gone))
    assert place is not None
    place.deleted_at = datetime.now(UTC)
    await db_session.commit()
    url = f"/api/trips/{t}/days/{d['id']}/stops"
    r = await a.post(url, {"place_id": gone})
    assert r.status_code == 422, r.text
    r = await a.patch(f"/api/trips/{t}/stops/{s['id']}", {"place_id": gone})
    assert r.status_code == 422, r.text
    assert len(_order((await _days(a, t))[0]["stops"])) == 1


async def test_duplicate_day_id_conflicts_before_resequencing(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    ids = [(await _day(a, t))["id"] for _ in range(3)]
    r = await a.post(f"/api/trips/{t}/days", {"id": ids[1], "position": 0})
    assert r.status_code == 409
    days = await _days(a, t)
    assert _order(days) == ids and _contiguous(days)


async def test_duplicate_stop_id_conflicts_before_resequencing(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    p = await _place(db_session)
    d = (await _day(a, t))["id"]
    ids = [(await _stop(a, t, d, p))["id"] for _ in range(3)]
    r = await a.post(f"/api/trips/{t}/days/{d}/stops", {"place_id": p, "id": ids[1], "position": 0})
    assert r.status_code == 409
    stops = (await _days(a, t))[0]["stops"]
    assert _order(stops) == ids and _contiguous(stops)


async def test_service_duplicate_day_id_keeps_positions_in_session(
    db_session: AsyncSession,
) -> None:
    user = User(email="svc@example.com")
    db_session.add(user)
    trip = Trip(title="Iberia", travel_style="road_trip")
    db_session.add(trip)
    await db_session.flush()
    access = TripAccess(trip=trip, user=user, role="owner")
    days = [Day(trip_id=trip.id, position=i) for i in range(3)]
    db_session.add_all(days)
    await db_session.flush()
    ids = [d.id for d in days]
    # No router is needed: the 409 is raised before any leg is routed.
    with pytest.raises(HTTPException) as exc:
        await itinerary_service.create_day(
            db_session,
            access,
            None,
            DayCreate(id=ids[1], position=0),  # type: ignore[arg-type]
        )
    assert exc.value.status_code == 409
    rows = list(
        await db_session.scalars(select(Day).where(Day.trip_id == trip.id).order_by(Day.position))
    )
    assert [d.id for d in rows] == ids
    assert [d.position for d in rows] == [0, 1, 2]


async def test_service_duplicate_stop_id_keeps_positions_in_session(
    db_session: AsyncSession,
) -> None:
    user = User(email="svc@example.com")
    db_session.add(user)
    trip = Trip(title="Iberia", travel_style="road_trip")
    db_session.add(trip)
    await db_session.flush()
    access = TripAccess(trip=trip, user=user, role="owner")
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    place = Place(
        name="Cabo da Roca", location=(-9.5, 38.78), country_code="PT", timezone="Europe/Lisbon"
    )
    db_session.add(place)
    await db_session.flush()
    stops = [Stop(day_id=day.id, position=i, place_id=place.id, kind="sight") for i in range(3)]
    db_session.add_all(stops)
    await db_session.flush()
    ids = [s.id for s in stops]
    body = StopCreate(id=ids[1], place_id=place.id, position=0)
    with pytest.raises(HTTPException) as exc:
        await itinerary_service.create_stop(
            db_session,
            access,
            None,
            day.id,
            body,  # type: ignore[arg-type]
        )
    assert exc.value.status_code == 409
    rows = list(
        await db_session.scalars(select(Stop).where(Stop.day_id == day.id).order_by(Stop.position))
    )
    assert [s.id for s in rows] == ids
    assert [s.position for s in rows] == [0, 1, 2]
