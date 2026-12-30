"""`stops.hours_confirmed_for` ("it's open" on a stop) through sync, REST and the checks."""

import uuid

from rumbo.trips.models import Place
from tests.helpers.sync import _id, _two_user_trip, change, place_change, pull, push, seed

CLOSED = {"closed", "closed_all_day", "closes_during_visit"}
DATE = "2026-11-09"  # a Monday


def _result(r) -> dict:  # type: ignore[no-untyped-def]
    assert r.status_code == 200, r.text
    return r.json()["results"][0]


async def _stop_row(actor, stop: str) -> dict:  # type: ignore[no-untyped-def]
    return next(s for s in (await pull(actor))["stops"] if s["id"] == stop)


async def _codes(actor, trip: str) -> set[str]:  # type: ignore[no-untyped-def]
    r = await actor.get(f"/api/trips/{trip}/feasibility")
    assert r.status_code == 200, r.text
    return {i["code"] for i in r.json()} & CLOSED


async def _closed_trip(actor, db_session):  # type: ignore[no-untyped-def]
    """A dated two-day trip whose day 1 stop is at a place closed on Mondays and Tuesdays."""
    d = await seed(actor)
    r = await actor.client.patch(
        f"/api/trips/{d['trip']}",
        json={"start_date": DATE, "end_date": "2026-11-10"},
        headers=actor._headers(),
    )
    assert r.status_code == 200, r.text
    place = await db_session.get(Place, uuid.UUID(d["place"]))
    place.opening_hours = "We-Su 09:00-17:00"
    await db_session.commit()
    return d


async def test_confirm_syncs_to_members_and_undo_brings_the_warning_back(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    d = await _closed_trip(a, db_session)
    assert await _codes(a, d["trip"]) == {"closed_all_day"}
    assert (await _stop_row(a, d["s1"]))["hours_confirmed_for"] is None
    for stop in (d["s1"], d["s2"]):
        row = _result(await push(a, change("stops", stop, {"hours_confirmed_for": DATE}, 1)))
        assert row["status"] == "applied", row
    assert (await _stop_row(a, d["s1"]))["hours_confirmed_for"] == DATE
    assert await _codes(a, d["trip"]) == set()
    version = (await _stop_row(a, d["s1"]))["version"]
    undo = change("stops", d["s1"], {"hours_confirmed_for": None}, version)
    assert _result(await push(a, undo))["status"] == "applied"
    assert await _codes(a, d["trip"]) == {"closed_all_day"}


async def test_other_member_sees_the_confirmation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    p, day, s = _id(), _id(), _id()
    await push(
        a,
        place_change(p),
        change("days", day, {"trip_id": t, "position": 0}),
        change("stops", s, {"day_id": day, "place_id": p, "position": 0}),
    )
    row = _result(await push(a, change("stops", s, {"hours_confirmed_for": DATE}, 1)))
    assert row["status"] == "applied", row
    assert (await _stop_row(b, s))["hours_confirmed_for"] == DATE


async def test_viewer_cannot_set_it_through_sync_or_rest(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    d = await _closed_trip(a, db_session)
    viewer = await make_actor("v@example.com")
    r = await a.invite(d["trip"], "v@example.com", "viewer")
    assert r.status_code == 201, r.text
    row = _result(await push(viewer, change("stops", d["s1"], {"hours_confirmed_for": DATE}, 1)))
    assert (row["status"], row["code"]) == ("rejected", "forbidden")
    r = await viewer.patch(f"/api/trips/{d['trip']}/stops/{d['s1']}", {"hours_confirmed_for": DATE})
    assert r.status_code == 403, r.text
    assert (await _stop_row(a, d["s1"]))["hours_confirmed_for"] is None


async def test_foreign_trip_stop_cannot_be_confirmed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    d = await _closed_trip(a, db_session)
    other = await make_actor("o@example.com")
    change_ = change("stops", d["s1"], {"hours_confirmed_for": DATE}, 1)
    assert _result(await push(other, change_))["status"] == "rejected"
    r = await other.patch(f"/api/trips/{d['trip']}/stops/{d['s1']}", {"hours_confirmed_for": DATE})
    assert r.status_code == 404, r.text
    assert (await _stop_row(a, d["s1"]))["hours_confirmed_for"] is None


async def test_rejects_a_value_that_is_not_a_date(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    d = await _closed_trip(a, db_session)
    for bad in ("yes", "2026-13-40", ["2026-11-09"], {"d": 1}):
        row = _result(await push(a, change("stops", d["s1"], {"hours_confirmed_for": bad}, 1)))
        assert (row["status"], row["code"]) == ("rejected", "invalid"), (bad, row)


async def test_rest_patch_sets_it_and_moving_day_or_trip_start_brings_the_check_back(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    d = await _closed_trip(a, db_session)
    url = f"/api/trips/{d['trip']}/stops/{d['s1']}"
    for stop in (d["s1"], d["s2"]):
        r = await a.patch(f"/api/trips/{d['trip']}/stops/{stop}", {"hours_confirmed_for": DATE})
        assert r.status_code == 200, r.text
        assert r.json()["hours_confirmed_for"] == DATE
    assert await _codes(a, d["trip"]) == set()
    # A new arrival time on the same date keeps the confirmation.
    r = await a.patch(url, {"planned_arrival": "20:00:00"})
    assert r.json()["hours_confirmed_for"] == DATE
    assert await _codes(a, d["trip"]) == set()
    day2 = await a.post(f"/api/trips/{d['trip']}/days", {})
    assert day2.status_code == 201, day2.text
    assert (await a.patch(url, {"day_id": day2.json()["id"]})).status_code == 200
    assert await _codes(a, d["trip"]) == {"closed"}
    assert (await a.patch(url, {"day_id": d["day"]})).status_code == 200
    assert await _codes(a, d["trip"]) == set()
    r = await a.client.patch(
        f"/api/trips/{d['trip']}",
        json={"start_date": "2026-11-16", "end_date": "2026-11-18"},
        headers=a._headers(),
    )
    assert r.status_code == 200, r.text
    assert await _codes(a, d["trip"]) == {"closed", "closed_all_day"}


async def test_changing_the_place_clears_it_unless_confirmed_in_the_same_change(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    d = await _closed_trip(a, db_session)
    p2, p3 = _id(), _id()
    await push(a, place_change(p2, name="Two"), place_change(p3, name="Three"))
    url = f"/api/trips/{d['trip']}/stops/{d['s1']}"
    assert (await a.patch(url, {"hours_confirmed_for": DATE})).status_code == 200
    # Sending the unchanged place keeps it.
    r = await a.patch(url, {"place_id": d["place"]})
    assert r.json()["hours_confirmed_for"] == DATE
    r = await a.patch(url, {"place_id": p2})
    assert r.json()["hours_confirmed_for"] is None
    # An offline client that changed the place and then confirmed again, same date as before.
    assert (await a.patch(url, {"hours_confirmed_for": DATE})).status_code == 200
    version = (await _stop_row(a, d["s1"]))["version"]
    both = change("stops", d["s1"], {"place_id": p3, "hours_confirmed_for": DATE}, version)
    row = _result(await push(a, both))
    assert row["status"] == "applied", row
    assert row["row"]["hours_confirmed_for"] == DATE
    version = row["row"]["version"]
    row = _result(await push(a, change("stops", d["s1"], {"place_id": p2}, version)))
    assert row["row"]["hours_confirmed_for"] is None


async def test_create_without_the_field_from_an_older_client(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    d = await seed(a)
    assert (await _stop_row(a, d["s1"]))["hours_confirmed_for"] is None
