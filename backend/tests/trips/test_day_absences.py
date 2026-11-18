"""Day absences are dropped with their member (removal or leave) and with their day."""

import uuid
from datetime import timedelta

from sqlalchemy import select, text

from rumbo.trips.models import DayAbsence, Place
from tests.helpers.sync import _id, _two_user_trip, change, pull, push
from tests.helpers.trips import _day as _mkday
from tests.helpers.trips import _days


async def _absent(actor, trip, day, user):  # type: ignore[no-untyped-def]
    res = (
        await push(
            actor,
            change("day_absences", _id(), {"trip_id": trip, "day_id": day, "user_id": user}),
        )
    ).json()["results"][0]
    assert res["status"] == "applied", res
    return res["row"]


async def _day(actor, trip):  # type: ignore[no-untyped-def]
    return (await _mkday(actor, trip))["id"]


async def _live(actor):  # type: ignore[no-untyped-def]
    return {r["id"] for r in (await pull(actor))["day_absences"] if r["deleted_at"] is None}


async def test_member_removal_deletes_their_absences(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    mine = await _absent(a, t, d, uid["a"])
    theirs = await _absent(a, t, d, uid["b"])
    r = await a.delete(f"/api/trips/{t}/members/{uid['b']}")
    assert r.status_code == 204, r.text
    assert await _live(a) == {mine["id"]}
    changed = {x["id"]: x for x in (await pull(a))["day_absences"]}
    assert changed[theirs["id"]]["deleted_at"] is not None
    assert changed[theirs["id"]]["version"] == theirs["version"] + 1


async def test_member_removal_tombstone_arrives_in_an_incremental_pull(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    """The removal's tombstone is in an incremental pull (rumbo-3aq.65).

    The original flake took `since=pull().cursor` in a test whose db_session is one transaction,
    so every row's `now()` is the test's start while the cursor is the later clock; a slow host
    (setup > the 2 s overlap) made the tombstone look older than the cursor. Test-only: in
    production each request has its own transaction. The full-pull test above is immune. Here
    `since` is a second after the row's updated_at, inside the overlap, so only the overlap
    (not the exact boundary) has to hold."""
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    theirs = await _absent(a, t, d, uid["b"])
    now = await db_session.scalar(text("SELECT now()"))
    since = (now + timedelta(seconds=1)).isoformat()  # type: ignore[operator]
    r = await a.delete(f"/api/trips/{t}/members/{uid['b']}")
    assert r.status_code == 204, r.text
    changed = {x["id"]: x for x in (await pull(a, since))["day_absences"]}
    assert changed[theirs["id"]]["deleted_at"] is not None
    assert changed[theirs["id"]]["version"] == theirs["version"] + 1


async def test_leaving_deletes_own_absences(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    mine = await _absent(a, t, d, uid["a"])
    await _absent(b, t, d, uid["b"])
    r = await b.delete(f"/api/trips/{t}/members/{uid['b']}")
    assert r.status_code == 204, r.text
    assert await _live(a) == {mine["id"]}


async def test_deleting_a_day_deletes_its_absences(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    d1, d2 = await _day(a, t), await _day(a, t)
    await _absent(a, t, d1, uid["a"])
    keep = await _absent(a, t, d2, uid["a"])
    r = await a.delete(f"/api/trips/{t}/days/{d1}")
    assert r.status_code == 204, r.text
    assert await _live(a) == {keep["id"]}


async def test_removing_a_member_keeps_other_trips_absences(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    t2 = (await a.post("/api/trips", {"title": "Two", "travel_style": "road_trip"})).json()["id"]
    await a.invite(t2, "b@example.com", "editor")
    d1, d2 = await _day(a, t), await _day(a, t2)
    await _absent(a, t, d1, uid["b"])
    other = await _absent(a, t2, d2, uid["b"])
    assert (await a.delete(f"/api/trips/{t}/members/{uid['b']}")).status_code == 204
    assert other["id"] in await _live(a)
    rows = (await db_session.scalars(select(DayAbsence))).all()
    assert len(rows) == 2


async def test_stay_delete_with_days_and_nights_shrink_delete_absences(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    place = Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    stay = (await a.post(f"/api/trips/{t}/stays", {"place_id": str(place.id), "nights": 3})).json()
    days = await _days(a, t)
    ids = [d["id"] for d in days if d["stay_id"] == stay["id"]]
    assert len(ids) == 3
    rows = [await _absent(a, t, d, uid["a"]) for d in ids]
    r = await a.patch(f"/api/trips/{t}/stays/{stay['id']}", {"nights": 2})
    assert r.status_code == 200, r.text
    assert await _live(a) == {rows[0]["id"], rows[1]["id"]}
    r = await a.delete(f"/api/trips/{t}/stays/{stay['id']}?delete_days=true")
    assert r.status_code == 204, r.text
    assert await _live(a) == set()
