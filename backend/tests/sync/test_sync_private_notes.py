"""Private notes over sync: author-only pull and writes, viewers may write, unique target."""

from sqlalchemy import select

from rumbo.notes.models import PrivateNote
from tests.helpers.sync import _id, _two_user_trip, change, pull, push, seed
from tests.helpers.sync import ids as row_ids


def note_change(id, trip, base=None, **data):  # type: ignore[no-untyped-def]
    return change("private_notes", id, {"trip_id": trip, "text": "Pack sunscreen", **data}, base)


async def _create(actor, trip, **data):  # type: ignore[no-untyped-def]
    res = (await push(actor, note_change(_id(), trip, **data))).json()["results"][0]
    assert res["status"] == "applied", res
    return res["row"]


async def test_pull_returns_only_own_notes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    mine = await _create(a, t, text="A secret")
    theirs = await _create(b, t, text="B secret")
    assert mine["author_user_id"] == uid["a"]
    assert row_ids((await pull(a))["private_notes"]) == {mine["id"]}
    assert row_ids((await pull(b))["private_notes"]) == {theirs["id"]}
    # A full-trip pull does not leak either.
    assert row_ids((await pull(b, full_trips=t))["private_notes"]) == {theirs["id"]}


async def test_viewer_can_write_own_note(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    _, _, t, _ = await _two_user_trip(make_actor, db_session)
    viewer = await make_actor("c@example.com")
    row = await _create(viewer, t, text="Viewer note")
    res = (await push(viewer, note_change(row["id"], t, row["version"], text="Edited"))).json()
    assert res["results"][0]["status"] == "applied"
    assert res["results"][0]["row"]["text"] == "Edited"
    res = (
        await push(viewer, change("private_notes", row["id"], {}, row["version"] + 1, deleted=True))
    ).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["deleted_at"] is not None


async def test_forged_author_is_ignored(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    row = await _create(a, t, author_user_id=uid["b"])
    assert row["author_user_id"] == uid["a"]


async def test_update_of_foreign_note_is_rejected_like_unknown_id(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _create(a, t)
    foreign = (await push(b, note_change(row["id"], t, row["version"], text="Hijack"))).json()
    unknown = (await push(b, note_change(_id(), t, 1, text="Hijack"))).json()
    f, u = foreign["results"][0], unknown["results"][0]
    assert f["status"] == u["status"] == "rejected"
    assert (f["code"], f["message"]) == (u["code"], u["message"])
    assert f["row"] is None


async def test_delete_of_foreign_note_is_rejected_like_unknown_id(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _create(a, t)
    gone = change("private_notes", row["id"], {}, row["version"], deleted=True)
    f = (await push(b, gone)).json()["results"][0]
    u = (await push(b, change("private_notes", _id(), {}, 1, deleted=True))).json()["results"][0]
    assert f["status"] == u["status"] == "rejected"
    assert (f["code"], f["message"]) == (u["code"], u["message"])
    # The note is untouched.
    assert row_ids((await pull(a))["private_notes"]) == {row["id"]}
    assert (await pull(a))["private_notes"][0]["deleted_at"] is None


async def test_create_with_foreign_note_id_does_not_reveal_it(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _create(a, t)
    f = (await push(b, note_change(row["id"], t, text="Other"))).json()["results"][0]
    u = (await push(b, note_change(_id(), "not-a-uuid"))).json()["results"][0]
    assert f["status"] == "rejected" and f["row"] is None
    assert f["code"] == "invalid" and u["code"] == "invalid"


async def test_stranger_cannot_write_to_foreign_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    stranger = await make_actor("x@example.com")
    res = (await push(stranger, note_change(_id(), t))).json()["results"][0]
    assert res["status"] == "rejected"
    assert (await pull(stranger))["private_notes"] == []
    await _create(a, t)
    assert (await pull(stranger))["private_notes"] == []


async def test_day_and_stop_targets_and_uniqueness(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    trip_note = await _create(a, s["trip"])
    day_note = await _create(a, s["trip"], day_id=s["day"])
    stop_note = await _create(a, s["trip"], stop_id=s["s1"])
    assert trip_note["day_id"] is None and trip_note["stop_id"] is None
    assert day_note["day_id"] == s["day"] and stop_note["stop_id"] == s["s1"]
    # One live note per author and target.
    # A clashing create ends as a conflict carrying the existing row, never a silent refusal.
    for extra, existing in (
        ({}, trip_note),
        ({"day_id": s["day"]}, day_note),
        ({"stop_id": s["s1"]}, stop_note),
    ):
        res = (
            await push(a, note_change(_id(), s["trip"], text="Typed on the other device", **extra))
        ).json()["results"][0]
        assert res["status"] == "conflict", res
        assert res["row"]["id"] == existing["id"]
        assert res["row"]["text"] == "Pack sunscreen"
        assert res["row"]["version"] == existing["version"]
    assert len(row_ids((await pull(a))["private_notes"])) == 3
    # After a delete, a new note for the target is fine again.
    gone = change("private_notes", day_note["id"], {}, day_note["version"], deleted=True)
    res = (await push(a, gone)).json()["results"][0]
    assert res["status"] == "applied"
    await _create(a, s["trip"], day_id=s["day"])


async def test_rejects_both_targets_and_foreign_targets(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    s = await seed(b)  # b's own other trip
    d = _id()
    assert (await push(a, change("days", d, {"trip_id": t, "title": "D"}))).status_code == 200
    both = (await push(a, note_change(_id(), t, day_id=d, stop_id=_id()))).json()["results"][0]
    assert both["status"] == "rejected"
    # A day of another trip cannot be targeted.
    other = (await push(a, note_change(_id(), t, day_id=s["day"]))).json()["results"][0]
    assert other["status"] == "rejected"
    missing = (await push(a, note_change(_id(), t, stop_id=_id()))).json()["results"][0]
    assert missing["status"] == "rejected"


async def test_text_rules_and_no_retarget(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    res = (await push(a, note_change(_id(), s["trip"], text="   "))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid"
    res = (await push(a, note_change(_id(), s["trip"], text="x" * 20001))).json()["results"][0]
    assert res["status"] == "rejected"
    row = await _create(a, s["trip"], text="  hi  ")
    assert row["text"] == "hi"
    res = (
        await push(a, note_change(row["id"], s["trip"], row["version"], day_id=s["day"]))
    ).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid"


async def test_retried_create_is_idempotent_and_stale_update_conflicts(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    s = await seed(a)
    nid = _id()
    first = (await push(a, note_change(nid, s["trip"]))).json()["results"][0]
    again = (await push(a, note_change(nid, s["trip"]))).json()["results"][0]
    assert first["status"] == again["status"] == "applied"
    assert len(list(await db_session.scalars(select(PrivateNote)))) == 1
    ok = (await push(a, note_change(nid, s["trip"], 1, text="v2"))).json()["results"][0]
    assert ok["status"] == "applied" and ok["row"]["version"] == 2
    stale = (await push(a, note_change(nid, s["trip"], 1, text="v3"))).json()["results"][0]
    assert stale["status"] == "conflict" and stale["row"]["text"] == "v2"


async def test_clash_check_ignores_other_members_notes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    theirs = await _create(b, t, text="B secret")
    mine = (await push(a, note_change(_id(), t, text="A text"))).json()["results"][0]
    assert mine["status"] == "applied" and mine["row"]["id"] != theirs["id"]


async def test_keep_mine_after_clash_updates_existing_note(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    existing = await _create(a, s["trip"], day_id=s["day"], text="Phone")
    res = (await push(a, note_change(_id(), s["trip"], day_id=s["day"], text="Laptop"))).json()[
        "results"
    ][0]
    assert res["status"] == "conflict" and res["row"]["id"] == existing["id"]
    update = change("private_notes", existing["id"], {"text": "Laptop"}, res["row"]["version"])
    mine = (await push(a, update)).json()["results"][0]
    assert mine["status"] == "applied" and mine["row"]["text"] == "Laptop"
