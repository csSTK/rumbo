import datetime as dt
import uuid

import pytest

from rumbo.auth import service as auth_service
from rumbo.trips.models import DayAbsence
from rumbo.visited import router as visited_router
from rumbo.visited import service as visited_service
from rumbo.visited.models import VisitedCache
from tests.helpers.trips import _day, _place, _stop, _trip

NOW = dt.datetime(2030, 1, 1, 12, tzinfo=dt.UTC)


def _fix_clock(actor) -> None:  # type: ignore[no-untyped-def]
    actor.app.dependency_overrides[visited_router.get_clock] = lambda: lambda: NOW


async def _past_trip(actor, db, place_name="Lisboa", **extra):  # type: ignore[no-untyped-def]
    t = await _trip(actor, start_date="2027-05-01", end_date="2027-05-02", **extra)
    day = await _day(actor, t)
    await _stop(actor, t, day["id"], await _place(db, place_name))
    return t, day["id"]


async def _visited(actor):  # type: ignore[no-untyped-def]
    r = await actor.get("/api/me/visited")
    assert r.status_code == 200, r.text
    return r


async def test_requires_a_session(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.client.cookies.clear()
    assert (await a.get("/api/me/visited")).status_code == 401


async def test_returns_only_my_data_with_no_store(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    _fix_clock(a)
    _fix_clock(b)
    ta, _ = await _past_trip(a, db_session, "Lisboa")
    r = await _visited(a)
    assert r.headers["cache-control"] == "no-store"
    assert [t["id"] for t in r.json()["trips"]] == [ta]
    assert (await _visited(b)).json()["trips"] == []
    assert (await _visited(b)).json()["stats"]["trips"] == 0


async def test_second_get_without_writes_computes_once(  # type: ignore[no-untyped-def]
    make_actor, db_session, monkeypatch
) -> None:
    a = await make_actor("a@example.com")
    _fix_clock(a)
    await _past_trip(a, db_session)
    calls: list[int] = []
    real = visited_service.compute_visited

    async def spy(*args, **kwargs):  # type: ignore[no-untyped-def]
        calls.append(1)
        return await real(*args, **kwargs)

    monkeypatch.setattr(visited_service, "compute_visited", spy)
    first = await _visited(a)
    second = await _visited(a)
    assert first.json() == second.json() and len(calls) == 1


async def test_another_members_stop_and_my_absence_refresh_the_result(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _fix_clock(a)
    t, day = await _past_trip(a, db_session, "Lisboa")
    assert (await a.invite(t, "b@example.com", "editor")).status_code == 201
    b = await make_actor("b@example.com")
    first = (await _visited(a)).json()
    assert {p["name"] for p in first["places"]} == {"Lisboa"}

    # Another member adds a stop through the REST API: my cache must not be served.
    await _stop(b, t, day, await _place(db_session, "Porto"))
    second = (await _visited(a)).json()
    assert {p["name"] for p in second["places"]} == {"Lisboa", "Porto"}

    # A day absence set for me (not by me) drops the day's places.
    me = await auth_service.get_or_create_user(db_session, "a@example.com")
    db_session.add(DayAbsence(trip_id=uuid.UUID(t), day_id=uuid.UUID(day), user_id=me.id))
    await db_session.flush()
    third = (await _visited(a)).json()
    assert third["places"] == [] and third["stats"]["places"] == 0


async def test_trip_deletion_drops_the_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _fix_clock(a)
    t, _ = await _past_trip(a, db_session)
    assert len((await _visited(a)).json()["trips"]) == 1
    assert (await a.delete(f"/api/trips/{t}")).status_code == 204
    assert (await _visited(a)).json()["trips"] == []


async def test_membership_removal_drops_the_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, _ = await _past_trip(a, db_session)
    assert (await a.invite(t, "b@example.com", "editor")).status_code == 201
    b = await make_actor("b@example.com")
    _fix_clock(b)
    assert len((await _visited(b)).json()["trips"]) == 1
    members = (await a.get(f"/api/trips/{t}/members")).json()
    bid = next(m["user_id"] for m in members if m["email"] == "b@example.com")
    assert (await a.delete(f"/api/trips/{t}/members/{bid}")).status_code == 204
    assert (await _visited(b)).json()["trips"] == []


@pytest.mark.parametrize("role", ["editor", "viewer"])
async def test_switch_off_removes_the_trip_for_me_only(make_actor, db_session, role) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _fix_clock(a)
    t, _ = await _past_trip(a, db_session)
    assert (await a.invite(t, "b@example.com", role)).status_code == 201
    b = await make_actor("b@example.com")
    _fix_clock(b)
    assert len((await _visited(b)).json()["trips"]) == 1
    r = await b.patch(f"/api/trips/{t}/members/me", {"count_in_visited": False})
    assert r.status_code == 200 and r.json() == {"role": role, "count_in_visited": False}
    assert (await _visited(b)).json()["trips"] == []
    assert len((await _visited(a)).json()["trips"]) == 1
    mine = (await b.get(f"/api/trips/{t}/members/me")).json()
    assert mine == {"role": role, "count_in_visited": False}
    r = await b.patch(f"/api/trips/{t}/members/me", {"count_in_visited": True})
    assert r.json()["count_in_visited"] is True
    assert len((await _visited(b)).json()["trips"]) == 1


async def test_invalid_cached_payload_is_recomputed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _fix_clock(a)
    t, _ = await _past_trip(a, db_session)
    first = (await _visited(a)).json()
    me = await auth_service.get_or_create_user(db_session, "a@example.com")
    row = await db_session.get(VisitedCache, me.id)
    assert row is not None
    row.payload = {"stats": "old shape", "trips": [{"id": t}]}
    await db_session.flush()
    r = await _visited(a)
    assert r.json() == first


async def test_payload_version_change_recomputes(make_actor, db_session, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _fix_clock(a)
    await _past_trip(a, db_session)
    calls: list[int] = []
    real = visited_service.compute_visited

    async def spy(*args, **kwargs):  # type: ignore[no-untyped-def]
        calls.append(1)
        return await real(*args, **kwargs)

    monkeypatch.setattr(visited_service, "compute_visited", spy)
    await _visited(a)
    monkeypatch.setattr(visited_service, "PAYLOAD_VERSION", visited_service.PAYLOAD_VERSION + 1)
    await _visited(a)
    assert len(calls) == 2
