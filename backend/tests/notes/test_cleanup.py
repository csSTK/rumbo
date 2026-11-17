"""Private notes are removed with their member, day, stop, and never leak into share or copy."""

import uuid

from sqlalchemy import delete, select

from rumbo.auth.models import User
from rumbo.integrations.routing import get_router
from rumbo.notes.models import PrivateNote
from rumbo.trips.models import Place
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.sync import _id, _two_user_trip, change, pull, push, seed
from tests.helpers.trips import _place, _stop, _trip


async def _note(actor, trip, **data):  # type: ignore[no-untyped-def]
    res = (
        await push(actor, change("private_notes", _id(), {"trip_id": trip, "text": "T", **data}))
    ).json()["results"][0]
    assert res["status"] == "applied", res
    return res["row"]


async def _live(db_session):  # type: ignore[no-untyped-def]
    db_session.expire_all()
    rows = await db_session.scalars(select(PrivateNote).where(PrivateNote.deleted_at.is_(None)))
    return {str(n.id) for n in rows}


async def test_member_removal_deletes_their_notes_only(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    na = await _note(a, t)
    nb = await _note(b, t)
    r = await a.delete(f"/api/trips/{t}/members/{uid['b']}")
    assert r.status_code == 204, r.text
    db_session.expire_all()
    ids = {str(n.id) for n in await db_session.scalars(select(PrivateNote))}
    assert ids == {na["id"]}
    assert nb["id"] not in ids


async def test_leaving_a_trip_deletes_own_notes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    na = await _note(a, t)
    await _note(b, t)
    r = await b.delete(f"/api/trips/{t}/members/{uid['b']}")
    assert r.status_code == 204, r.text
    db_session.expire_all()
    assert {str(n.id) for n in await db_session.scalars(select(PrivateNote))} == {na["id"]}


async def test_user_deletion_deletes_notes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    await _note(b, t)
    na = await _note(a, t)
    await db_session.execute(delete(User).where(User.id == uuid.UUID(uid["b"])))
    await db_session.commit()
    db_session.expire_all()
    assert {str(n.id) for n in await db_session.scalars(select(PrivateNote))} == {na["id"]}


async def test_day_delete_tombstones_notes_on_day_and_its_stops(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    s = await seed(a)
    keep = await _note(a, s["trip"])
    day_note = await _note(a, s["trip"], day_id=s["day"])
    stop_note = await _note(a, s["trip"], stop_id=s["s1"])
    r = await a.delete(f"/api/trips/{s['trip']}/days/{s['day']}")
    assert r.status_code == 204, r.text
    assert await _live(db_session) == {keep["id"]}
    # The author's devices get tombstones with the text cleared.
    pulled = {n["id"]: n for n in (await pull(a))["private_notes"]}
    for gone in (day_note, stop_note):
        assert pulled[gone["id"]]["deleted_at"] is not None
        assert pulled[gone["id"]]["text"] == ""
        assert pulled[gone["id"]]["version"] > gone["version"]


async def test_stop_delete_tombstones_notes_on_stop(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    s = await seed(a)
    on_stop = await _note(a, s["trip"], stop_id=s["s1"])
    other = await _note(a, s["trip"], stop_id=s["s2"])
    r = await a.delete(f"/api/trips/{s['trip']}/stops/{s['s1']}")
    assert r.status_code == 204, r.text
    assert await _live(db_session) == {other["id"]}
    assert on_stop["id"] not in await _live(db_session)


async def test_sync_stop_delete_tombstones_notes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    note = await _note(a, s["trip"], stop_id=s["s1"])
    res = (await push(a, change("stops", s["s1"], {}, 1, deleted=True))).json()["results"][0]
    assert res["status"] == "applied", res
    assert note["id"] not in await _live(db_session)


async def test_shared_view_and_copy_do_not_contain_notes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    _use(owner, FakeRouter())
    t = await _trip(owner, start_date="2027-05-01", end_date="2027-05-02", vehicle_profile="car")
    place = await _place(db_session, "Lisbon")
    d = _id()
    assert (await push(owner, change("days", d, {"trip_id": t}))).status_code == 200
    s = await _stop(owner, t, d, place, kind="sight")
    secret = "TOPSECRETNOTE"  # noqa: S105
    await _note(owner, t, text=secret)
    await _note(owner, t, day_id=d, text=secret)
    await _note(owner, t, stop_id=s["id"], text=secret)
    r = await owner.post(f"/api/trips/{t}/share-link")
    token = r.json()["token"]
    shared = await owner.client.get(f"/api/shared/{token}")
    assert shared.status_code == 200
    assert secret not in shared.text
    copier = await make_actor("copier@example.com")
    copier.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await copier.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    assert (await pull(copier, full_trips=r.json()["id"]))["private_notes"] == []
    db_session.expire_all()
    rows = await db_session.scalars(select(PrivateNote))
    assert {str(n.trip_id) for n in rows} == {t}


async def _stay_trip(actor, db_session):  # type: ignore[no-untyped-def]
    t = await _trip(actor, start_date="2027-05-01", end_date="2027-05-03")
    place = Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    place = str(place.id)
    r = await actor.post(f"/api/trips/{t}/stays", {"place_id": place, "nights": 2})
    assert r.status_code == 201, r.text
    days = (await actor.get(f"/api/trips/{t}/days")).json()
    return t, r.json()["id"], days, place


async def test_stay_delete_with_days_tombstones_day_and_stop_notes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    t, stay, days, place = await _stay_trip(a, db_session)
    stop = await _stop(a, t, days[0]["id"], place, kind="sight")
    on_day = await _note(a, t, day_id=days[0]["id"])
    on_stop = await _note(a, t, stop_id=stop["id"])
    trip_note = await _note(a, t)
    r = await a.delete(f"/api/trips/{t}/stays/{stay}?delete_days=true")
    assert r.status_code == 204, r.text
    live = await _live(db_session)
    assert live == {trip_note["id"]} and on_day["id"] not in live and on_stop["id"] not in live


async def test_stay_nights_down_tombstones_notes_of_removed_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    t, stay, days, place = await _stay_trip(a, db_session)
    kept = await _note(a, t, day_id=days[0]["id"])
    gone = await _note(a, t, day_id=days[1]["id"])
    r = await a.patch(f"/api/trips/{t}/stays/{stay}", {"nights": 1})
    assert r.status_code == 200, r.text
    live = await _live(db_session)
    assert kept["id"] in live and gone["id"] not in live
