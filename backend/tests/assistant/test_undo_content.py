"""Undo deletes are marked with `undo_with`: the server refuses the whole undo when the days or
stops it would delete carry content, and never destroys other members' private notes."""

import uuid

import pytest
from sqlalchemy import select

from rumbo.auth.models import User
from rumbo.bookings.models import Booking
from rumbo.journal.models import JournalEntry, JournalPhoto, TripTrack
from rumbo.notes.models import NOTE_TEXT_MAX, PrivateNote
from rumbo.trips.models import Day, DayAbsence, Stop
from tests.assistant.test_partial_confirm import days_of
from tests.assistant.test_stays import _nights
from tests.assistant.test_undo import _stay_chat, confirm
from tests.helpers.assistant import setup_chat
from tests.helpers.sync import invite, pull


async def grown(make_actor, db_session):  # type: ignore[no-untyped-def]
    """A dated trip whose 2-night stay the assistant grew to 4 nights."""
    a, tid, sid, stay = await _stay_chat(make_actor, db_session)
    await a.patch(f"/api/trips/{tid}", {"start_date": "2027-05-01", "end_date": "2027-05-04"})
    before = {
        "days": [d["id"] for d in await days_of(a, tid)],
        "end": (await a.get(f"/api/trips/{tid}")).json()["end_date"],
    }
    applied = await confirm(
        a, db_session, sid, [{"op": "set_stay_nights", "stay_id": stay["id"], "nights": 4}]
    )
    added = [d["id"] for d in await days_of(a, tid) if d["id"] not in before["days"]]
    assert len(added) == 2
    return a, tid, sid, applied, before, added


def marked(plan: list[dict]) -> list[dict]:  # type: ignore[type-arg]
    """What the client pushes: every day and stop delete names the rest of the undo."""
    keys = [f"{c['table']}:{c['id']}" for c in plan]
    return [
        {**c, "data": {"undo_with": keys}}
        if c["deleted"] and c["table"] in ("days", "stops")
        else c
        for c in plan
    ]


async def push(a, changes) -> list[dict]:  # type: ignore[no-untyped-def,type-arg]
    r = await a.post("/api/sync", {"changes": changes})
    assert r.status_code in (200, 409), r.text
    return r.json()["results"]


async def user_id(db, email: str) -> uuid.UUID:  # type: ignore[no-untyped-def]
    return (await db.scalars(select(User.id).where(User.email == email))).one()


def photo(day: str) -> JournalPhoto:
    return JournalPhoto(
        day_id=uuid.UUID(day),
        storage_key=uuid.uuid4().hex,
        thumb_key=uuid.uuid4().hex,
        width=10,
        height=10,
        content_type="image/jpeg",
        size=1,
    )


async def assert_untouched(a, tid, before, added) -> None:  # type: ignore[no-untyped-def]
    assert {d["id"] for d in await days_of(a, tid)} == set(before["days"]) | set(added)
    assert [n for n, _ in await _nights(a, tid)] == [4]
    assert (await a.get(f"/api/trips/{tid}")).json()["end_date"] != before["end"]


async def test_undo_delete_of_a_day_with_a_photo_refuses_the_whole_undo(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, _, applied, before, added = await grown(make_actor, db_session)
    row = photo(added[0])  # only one of the two appended days
    db_session.add(row)
    await db_session.commit()
    await db_session.refresh(row)
    row_id = row.id
    results = await push(a, marked(applied["undo"]))
    assert [(r["status"], r["code"]) for r in results] == [("rejected", "undo_has_content")] * len(
        results
    )
    await assert_untouched(a, tid, before, added)
    assert await db_session.scalar(select(JournalPhoto.id).where(JournalPhoto.id == row_id))


@pytest.mark.parametrize("kind", ["track", "journal", "absence", "stop", "own_note"])
async def test_undo_delete_is_refused_for_other_content_on_a_day(  # type: ignore[no-untyped-def]
    make_actor, db_session, kind
) -> None:
    a, tid, _, applied, before, added = await grown(make_actor, db_session)
    day = uuid.UUID(added[1])
    me = await user_id(db_session, "a@example.com")
    if kind == "track":
        db_session.add(TripTrack(day_id=day, geometry=[(1.0, 1.0), (2.0, 2.0)], point_count=2))
    elif kind == "journal":
        db_session.add(JournalEntry(day_id=day, author_user_id=me, text="Great day"))
    elif kind == "absence":
        db_session.add(DayAbsence(trip_id=uuid.UUID(tid), day_id=day, user_id=me))
    elif kind == "own_note":
        db_session.add(
            PrivateNote(trip_id=uuid.UUID(tid), day_id=day, author_user_id=me, text="mine")
        )
    else:
        place = (await days_of(a, tid))[0]["stops"][0]["place"]["id"]
        r = await a.post(f"/api/trips/{tid}/days/{added[1]}/stops", {"place_id": place})
        assert r.status_code == 201, r.text
    await db_session.commit()
    results = await push(a, marked(applied["undo"]))
    assert {(r["status"], r["code"]) for r in results} == {("rejected", "undo_has_content")}
    await assert_untouched(a, tid, before, added)


async def test_undo_without_added_content_applies_everything(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, _, applied, before, _added = await grown(make_actor, db_session)
    plan = marked(applied["undo"])
    for _ in range(2):  # a retried push (lost response) stays applied
        results = await push(a, plan)
        assert [r["status"] for r in results] == ["applied"] * len(results), results
    assert [d["id"] for d in await days_of(a, tid)] == before["days"]
    assert [n for n, _ in await _nights(a, tid)] == [2]
    assert (await a.get(f"/api/trips/{tid}")).json()["end_date"] == before["end"]


async def test_undo_delete_keeps_another_members_private_note_and_does_not_reveal_it(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, _, applied, before, added = await grown(make_actor, db_session)
    b = await make_actor("b@example.com")
    await invite(a, tid, "b@example.com", "editor")
    note = PrivateNote(
        trip_id=uuid.UUID(tid),
        day_id=uuid.UUID(added[0]),
        author_user_id=await user_id(db_session, "b@example.com"),
        text="secret",
    )
    db_session.add(note)
    await db_session.commit()
    results = await push(a, marked(applied["undo"]))
    assert [(r["status"], r["code"]) for r in results] == [("applied", None)] * len(results)
    await db_session.refresh(note)
    # The note moves to its author trip note: still readable by b, invisible to everyone else.
    assert (note.deleted_at, note.text, note.day_id, note.stop_id) == (None, "secret", None, None)
    assert b is not None


@pytest.mark.parametrize("linked", [False, True])
async def test_undo_delete_of_an_added_stop_keeps_others_notes_and_booking_links(  # type: ignore[no-untyped-def]
    make_actor, db_session, linked
) -> None:
    a, tid, d1, _, _, sid, place, _ = await setup_chat(make_actor, db_session, ai=False)
    op = {"op": "add_stop", "day_id": d1["id"], "place_id": str(place.id)}
    applied = await confirm(a, db_session, sid, [op])
    stop = uuid.UUID(applied["undo"][0]["id"])
    await make_actor("b@example.com")
    await invite(a, tid, "b@example.com", "editor")
    other = await user_id(db_session, "b@example.com")
    note = PrivateNote(trip_id=uuid.UUID(tid), stop_id=stop, author_user_id=other, text="secret")
    db_session.add(note)
    if linked:
        db_session.add(
            Booking(trip_id=uuid.UUID(tid), stop_id=stop, type="activity", source="manual")
        )
    await db_session.commit()
    results = await push(a, marked(applied["undo"]))
    expected = ("rejected", "undo_has_content") if linked else ("applied", None)
    assert [(r["status"], r["code"]) for r in results] == [expected]
    await db_session.refresh(note)
    assert (note.deleted_at, note.text) == (None, "secret")
    assert (note.stop_id is None) == (not linked)


async def test_undo_delete_of_a_changed_day_refuses_the_whole_undo(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, _, applied, before, added = await grown(make_actor, db_session)
    r = await a.patch(f"/api/trips/{tid}/days/{added[0]}", {"title": "Museum day"})
    assert r.status_code == 200, r.text
    results = await push(a, marked(applied["undo"]))
    assert {(r["status"], r["code"]) for r in results} == {("rejected", "undo_outdated")}
    await assert_untouched(a, tid, before, added)


async def test_undo_delete_ignores_content_the_same_push_removes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, _, applied, before, added = await grown(make_actor, db_session)
    place = (await days_of(a, tid))[0]["stops"][0]["place"]["id"]
    r = await a.post(f"/api/trips/{tid}/days/{added[0]}/stops", {"place_id": place})
    assert r.status_code == 201, r.text
    stop = r.json()
    version = next(s for s in (await a.get("/api/sync")).json()["stops"] if s["id"] == stop["id"])[
        "version"
    ]
    own = {
        "table": "stops",
        "id": stop["id"],
        "base_version": version,
        "deleted": True,
        "data": {},
    }
    results = await push(a, [own, *marked(applied["undo"])])
    assert [r["status"] for r in results] == ["applied"] * len(results), results
    assert [d["id"] for d in await days_of(a, tid)] == before["days"]


async def test_undo_with_is_validated(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, _, applied, before, added = await grown(make_actor, db_session)
    delete = next(c for c in applied["undo"] if c["deleted"])
    for bad in ("days:x", ["days; drop"], [1]):
        results = await push(a, [{**delete, "data": {"undo_with": bad}}])
        assert [(r["status"], r["code"]) for r in results] == [("rejected", "invalid")], bad
    await assert_untouched(a, tid, before, added)


async def test_undo_delete_by_an_outsider_reveals_nothing(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, _, applied, before, added = await grown(make_actor, db_session)
    db_session.add(photo(added[0]))
    await db_session.commit()
    outsider = await make_actor("x@example.com")
    results = await push(outsider, marked(applied["undo"]))
    assert {r["status"] for r in results} == {"rejected"}
    assert not {r["code"] for r in results} & {"undo_has_content", "undo_outdated"}
    await assert_untouched(a, tid, before, added)


async def test_plain_day_delete_still_removes_its_photos(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    """Delete day / Fewer nights were confirmed by the user: unchanged without the marker."""
    a, tid, _, applied, _before, added = await grown(make_actor, db_session)
    row = photo(added[1])
    db_session.add(row)
    await db_session.commit()
    await db_session.refresh(row)
    row_id = row.id
    delete = next(c for c in applied["undo"] if c["deleted"] and c["id"] == added[1])
    results = await push(a, [delete])
    assert [r["status"] for r in results] == ["applied"], results
    assert await db_session.scalar(select(JournalPhoto.id).where(JournalPhoto.id == row_id)) is None


async def stop_on(a, tid, day) -> dict:  # type: ignore[no-untyped-def,type-arg]
    """A stop added to `day` after the confirm, as sync serves it."""
    place = (await days_of(a, tid))[0]["stops"][0]["place"]["id"]
    r = await a.post(f"/api/trips/{tid}/days/{day}/stops", {"place_id": place})
    assert r.status_code == 201, r.text
    return await synced(a, "stops", r.json()["id"])


async def synced(a, table, id) -> dict:  # type: ignore[no-untyped-def,type-arg]
    return next(x for x in (await a.get("/api/sync")).json()[table] if x["id"] == id)


def change(table, row, data) -> dict:  # type: ignore[no-untyped-def,type-arg]
    return {
        "table": table,
        "id": row["id"],
        "base_version": row["version"],
        "deleted": False,
        "data": data,
    }


@pytest.mark.parametrize("how", ["moved", "reordered"])
async def test_a_stop_the_user_moves_in_the_same_push_is_not_destroyed(  # type: ignore[no-untyped-def]
    make_actor, db_session, how
) -> None:
    a, tid, _, applied, before, added = await grown(make_actor, db_session)
    stop = await stop_on(a, tid, added[0])
    target = before["days"][0] if how == "moved" else added[0]
    mine = change("stops", stop, {"day_id": target, "position": 0})
    results = await push(a, [mine, *marked(applied["undo"])])
    assert results[0]["status"] == "applied", results
    assert {(r["status"], r["code"]) for r in results[1:]} == {("rejected", "undo_has_content")}
    kept = await synced(a, "stops", stop["id"])
    assert (kept["deleted_at"], kept["day_id"]) == (None, target)


async def test_a_booking_the_user_unlinks_in_the_same_push_refuses_the_undo(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, _, _, sid, place, _ = await setup_chat(make_actor, db_session, ai=False)
    op = {"op": "add_stop", "day_id": d1["id"], "place_id": str(place.id)}
    applied = await confirm(a, db_session, sid, [op])
    stop = applied["undo"][0]["id"]
    booking = Booking(
        trip_id=uuid.UUID(tid), stop_id=uuid.UUID(stop), type="activity", source="manual"
    )
    db_session.add(booking)
    await db_session.commit()
    await db_session.refresh(booking)
    row = await synced(a, "bookings", str(booking.id))
    mine = change("bookings", row, {"stop_id": None})
    results = await push(a, [*marked(applied["undo"]), mine])
    assert (results[0]["status"], results[0]["code"]) == ("rejected", "undo_has_content")
    kept = await synced(a, "bookings", row["id"])
    assert (kept["stop_id"], results[-1]["status"]) == (None, "applied"), results


async def test_the_undos_own_move_off_an_added_day_runs_before_the_delete(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, _, applied, before, added = await grown(make_actor, db_session)
    stop = await stop_on(a, tid, added[0])
    move = change("stops", stop, {"day_id": before["days"][0], "position": 0})
    results = await push(a, marked([*applied["undo"], move]))
    assert [r["status"] for r in results] == ["applied"] * len(results), results
    assert [d["id"] for d in await days_of(a, tid)] == before["days"]
    kept = await synced(a, "stops", stop["id"])
    assert (kept["deleted_at"], kept["day_id"], kept["position"]) == (None, before["days"][0], 0)


@pytest.mark.parametrize("who", ["viewer", "removed"])
async def test_undo_delete_by_a_viewer_or_removed_member_is_refused_and_reveals_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session, who
) -> None:
    a, tid, _, applied, before, added = await grown(make_actor, db_session)
    db_session.add(photo(added[0]))
    await db_session.commit()
    b = await make_actor("b@example.com")
    await invite(a, tid, "b@example.com", "viewer" if who == "viewer" else "editor")
    if who == "removed":
        other = await user_id(db_session, "b@example.com")
        r = await a.delete(f"/api/trips/{tid}/members/{other}")
        assert r.status_code == 204, r.text
    results = await push(b, marked(applied["undo"]))
    codes = {r["code"] for r in results}
    assert {r["status"] for r in results} == {"rejected"}
    assert codes <= {"forbidden", "not_found"}, results
    await assert_untouched(a, tid, before, added)


@pytest.mark.parametrize("named", ["random", "current", "stale"])
async def test_a_foreign_stop_in_an_undo_answers_like_an_unknown_one(  # type: ignore[no-untyped-def]
    make_actor, db_session, named
) -> None:
    """The editor of this trip names a stop of another trip as one of the undo's moves."""
    a, tid, _, applied, before, _added = await grown(make_actor, db_session)
    c = await make_actor("c@example.com")
    r = await c.post("/api/trips", {"title": "Theirs", "travel_style": "road_trip"})
    assert r.status_code == 201, r.text
    foreign_day = Day(trip_id=uuid.UUID(r.json()["id"]), position=0)
    db_session.add(foreign_day)
    await db_session.flush()
    place = uuid.UUID((await days_of(a, tid))[0]["stops"][0]["place"]["id"])
    stop = Stop(day_id=foreign_day.id, place_id=place, position=0)
    db_session.add(stop)
    await db_session.commit()
    await db_session.refresh(stop)
    await db_session.refresh(foreign_day)
    day_id, stop_id, version = foreign_day.id, stop.id, stop.version
    row = {
        "id": str(uuid.uuid4() if named == "random" else stop_id),
        "version": version + 5 if named == "stale" else version,
    }
    move = change("stops", row, {"day_id": before["days"][0], "position": 0})
    results = await push(a, marked([*applied["undo"], move]))
    answers = [(x["status"], x["code"]) for x in results]
    assert answers == [("applied", None)] * len(applied["undo"]) + [("rejected", "not_found")]
    assert results[-1]["row"] is None
    kept = await db_session.scalar(
        select(Stop).where(Stop.id == stop_id).execution_options(populate_existing=True)
    )
    assert (kept.day_id, kept.version, kept.deleted_at) == (day_id, version, None)


async def test_undo_delete_merges_a_kept_note_into_the_authors_trip_note(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, _, applied, _, added = await grown(make_actor, db_session)
    await make_actor("b@example.com")
    await invite(a, tid, "b@example.com", "editor")
    author = await user_id(db_session, "b@example.com")
    trip_note = PrivateNote(trip_id=uuid.UUID(tid), author_user_id=author, text="mine")
    day_note = PrivateNote(
        trip_id=uuid.UUID(tid), day_id=uuid.UUID(added[0]), author_user_id=author, text="secret"
    )
    db_session.add_all([trip_note, day_note])
    await db_session.commit()
    results = await push(a, marked(applied["undo"]))
    assert [r["status"] for r in results] == ["applied"] * len(results)
    await db_session.refresh(trip_note)
    await db_session.refresh(day_note)
    assert trip_note.text == "mine\n\nsecret"
    assert (day_note.deleted_at is not None, day_note.text) == (True, "")
    # The undoing user's own pull holds no note of b.
    assert (await pull(a))["private_notes"] == []


async def test_undo_delete_never_cuts_a_note_that_does_not_fit_the_trip_note(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, _, applied, _before, added = await grown(make_actor, db_session)
    await make_actor("b@example.com")
    await invite(a, tid, "b@example.com", "editor")
    author = await user_id(db_session, "b@example.com")
    long = "x" * (NOTE_TEXT_MAX - 3)
    trip_note = PrivateNote(trip_id=uuid.UUID(tid), author_user_id=author, text=long)
    note = PrivateNote(
        trip_id=uuid.UUID(tid), day_id=uuid.UUID(added[0]), author_user_id=author, text="secret"
    )
    db_session.add_all([trip_note, note])
    await db_session.commit()
    results = await push(a, marked(applied["undo"]))
    assert [r["status"] for r in results] == ["applied"] * len(results), results
    await db_session.refresh(note)
    await db_session.refresh(trip_note)
    assert (note.deleted_at, note.text, note.day_id) == (None, "secret", uuid.UUID(added[0]))
    assert trip_note.text == long


@pytest.mark.parametrize("has_trip_note", [False, True])
async def test_undo_delete_lets_the_same_push_delete_the_authors_note(  # type: ignore[no-untyped-def]
    make_actor, db_session, has_trip_note
) -> None:
    a, tid, _, applied, _before, added = await grown(make_actor, db_session)
    me = await user_id(db_session, "a@example.com")
    note = PrivateNote(
        trip_id=uuid.UUID(tid), day_id=uuid.UUID(added[0]), author_user_id=me, text="gone"
    )
    trip_note = PrivateNote(trip_id=uuid.UUID(tid), author_user_id=me, text="keep")
    db_session.add_all([note, trip_note] if has_trip_note else [note])
    await db_session.commit()
    await db_session.refresh(note)
    own = {
        "table": "private_notes",
        "id": str(note.id),
        "base_version": note.version,
        "deleted": True,
        "data": {},
    }
    results = await push(a, [own, *marked(applied["undo"])])
    assert [r["status"] for r in results] == ["applied"] * len(results), results
    await db_session.refresh(note)
    assert note.deleted_at is not None
    if has_trip_note:
        await db_session.refresh(trip_note)
        assert trip_note.text == "keep"
