"""Journal entries over sync: roles, author stamping, trimming, scoping, conflicts, day cascade."""

from tests.helpers.sync import _id, _two_user_trip, change, pull, push
from tests.helpers.sync import ids as row_ids


def entry_change(id, day, base=None, **data):  # type: ignore[no-untyped-def]
    return change("journal_entries", id, {"day_id": day, "text": "Great day", **data}, base)


async def _day(actor, trip):  # type: ignore[no-untyped-def]
    d = _id()
    res = (await push(actor, change("days", d, {"trip_id": trip, "title": "D1"}))).json()
    assert res["results"][0]["status"] == "applied", res
    return d


async def _create(actor, day, **data):  # type: ignore[no-untyped-def]
    res = (await push(actor, entry_change(_id(), day, **data))).json()["results"][0]
    assert res["status"] == "applied", res
    return res["row"]


async def test_create_stamps_author_and_all_members_pull(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    # A forged author is ignored: the caller is the author.
    row = await _create(b, d, text="  Lovely  ", author_user_id=uid["a"])
    assert row["author_user_id"] == uid["b"] and row["text"] == "Lovely"
    viewer = await make_actor("c@example.com")
    for actor in (a, b, viewer):
        assert row_ids((await pull(actor))["journal_entries"]) == {row["id"]}


async def test_several_entries_per_day(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    await _create(a, d)
    await _create(b, d)
    assert len((await pull(a))["journal_entries"]) == 2


async def test_viewer_cannot_write(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    viewer = await make_actor("c@example.com")
    d = await _day(a, t)
    res = (await push(viewer, entry_change(_id(), d))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "forbidden", res
    row = await _create(a, d)
    res = (await push(viewer, entry_change(row["id"], d, row["version"], text="X"))).json()[
        "results"
    ][0]
    assert res["status"] == "rejected" and res["code"] == "forbidden", res
    res = (
        await push(viewer, change("journal_entries", row["id"], {}, row["version"], deleted=True))
    ).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "forbidden", res


async def test_stranger_cannot_write_or_read(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    await _create(a, d)
    s = await make_actor("d@example.com")
    res = (await push(s, entry_change(_id(), d))).json()["results"][0]
    assert res["status"] == "rejected", res
    assert (await pull(s))["journal_entries"] == []


async def test_text_validation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    for text in ("", "   ", "x" * 20001):
        res = (await push(a, entry_change(_id(), d, text=text))).json()["results"][0]
        assert res["status"] == "rejected" and res["code"] == "invalid", (len(text), res)
    ok = await _create(a, d, text="x" * 20000)
    assert len(ok["text"]) == 20000


async def test_day_must_exist_in_caller_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    res = (await push(a, entry_change(_id(), _id()))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "not_found", res
    other = await make_actor("d@example.com")
    t2 = _id()
    from tests.helpers.sync import trip_change

    await push(other, trip_change(t2))
    foreign = await _day(other, t2)
    res = (await push(a, entry_change(_id(), foreign))).json()["results"][0]
    assert res["status"] == "rejected", res


async def test_update_conflict_noop_and_no_move(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    d2 = await _day(a, t)
    row = await _create(b, d)
    same = (await push(b, entry_change(row["id"], d, row["version"]))).json()["results"][0]
    assert same["status"] == "applied" and same["row"]["version"] == row["version"]
    upd = (await push(b, entry_change(row["id"], d, row["version"], text="Edited"))).json()[
        "results"
    ][0]
    assert upd["status"] == "applied" and upd["row"]["text"] == "Edited"
    assert upd["row"]["author_user_id"] == uid["b"]  # editing never changes the author
    stale = (await push(a, entry_change(row["id"], d, row["version"], text="Old"))).json()[
        "results"
    ][0]
    assert stale["status"] == "conflict" and stale["row"]["text"] == "Edited"
    moved = (await push(a, entry_change(row["id"], d2, upd["row"]["version"]))).json()["results"][0]
    assert moved["status"] == "rejected" and moved["code"] == "invalid", moved
    forged = (
        await push(
            a,
            entry_change(
                row["id"], d, upd["row"]["version"], text="Again", author_user_id=uid["c"]
            ),
        )
    ).json()["results"][0]
    assert forged["row"]["author_user_id"] == uid["b"]


async def test_create_retry_is_idempotent(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    i = _id()
    body = entry_change(i, d, text="  Hello ")
    first = (await push(a, body)).json()["results"][0]
    again = (await push(a, body)).json()["results"][0]
    assert again["status"] == "applied" and again["row"]["version"] == first["row"]["version"]
    other = (await push(a, entry_change(i, d, text="Different"))).json()["results"][0]
    assert other["status"] == "conflict"


async def test_delete_soft_and_idempotent(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    row = await _create(b, d)
    res = (
        await push(a, change("journal_entries", row["id"], {}, row["version"], deleted=True))
    ).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["deleted_at"] is not None
    again = (
        await push(a, change("journal_entries", row["id"], {}, row["version"], deleted=True))
    ).json()["results"][0]
    assert again["status"] == "applied"
    pulled = (await pull(a))["journal_entries"]
    assert [r["deleted_at"] is not None for r in pulled] == [True]


async def test_deleted_day_tombstones_entry_and_blocks_writes(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    """A day delete tombstones its entries (text cleared, version bumped); they can't be edited."""
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    row = await _create(a, d)
    day = next(r for r in (await pull(a))["days"] if r["id"] == d)
    res = (await push(a, change("days", d, {}, day["version"], deleted=True))).json()["results"][0]
    assert res["status"] == "applied", res
    pulled = await pull(a)
    assert next(r for r in pulled["days"] if r["id"] == d)["deleted_at"] is not None
    entries = {r["id"]: r for r in pulled["journal_entries"]}
    assert entries[row["id"]]["deleted_at"] is not None and entries[row["id"]]["text"] == ""
    assert entries[row["id"]]["version"] > row["version"]
    upd = (
        await push(a, entry_change(row["id"], d, entries[row["id"]]["version"], text="Late"))
    ).json()
    assert upd["results"][0]["status"] != "applied"


async def test_removed_member_loses_entries(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    row = await _create(b, d)
    assert (await a.delete(f"/api/trips/{t}/members/{uid['b']}")).status_code == 204
    assert (await pull(b))["journal_entries"] == []
    assert row_ids((await pull(a))["journal_entries"]) == {row["id"]}
    res = (await push(b, entry_change(row["id"], d, row["version"], text="Sneaky"))).json()
    assert res["results"][0]["status"] == "rejected" and res["results"][0]["code"] == "not_found"
    res = (
        await push(b, change("journal_entries", row["id"], {}, row["version"], deleted=True))
    ).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "not_found", res
    # The entry stays, still attributed to the removed user (no cascade on membership).
    kept = next(r for r in (await pull(a))["journal_entries"] if r["id"] == row["id"])
    assert kept["author_user_id"] == uid["b"] and kept["text"] == "Great day"


async def test_other_editor_cannot_update_or_delete_note(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    own = await _create(a, d, text="Owner note")
    res = (await push(b, entry_change(own["id"], d, own["version"], text="Hijack"))).json()[
        "results"
    ][0]
    assert res["status"] == "rejected" and res["code"] == "forbidden", res
    res = (
        await push(b, change("journal_entries", own["id"], {}, own["version"], deleted=True))
    ).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "forbidden", res
    pulled = {r["id"]: r for r in (await pull(a))["journal_entries"]}
    assert pulled[own["id"]]["text"] == "Owner note" and not pulled[own["id"]].get("deleted_at")


async def test_author_and_owner_can_update_and_delete_note(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    row = await _create(b, d, text="One")
    res = (await push(b, entry_change(row["id"], d, row["version"], text="Two"))).json()["results"][
        0
    ]
    assert res["status"] == "applied" and res["row"]["text"] == "Two", res
    res = (await push(a, entry_change(row["id"], d, res["row"]["version"], text="Three"))).json()[
        "results"
    ][0]
    assert res["status"] == "applied" and res["row"]["text"] == "Three", res
    assert res["row"]["author_user_id"] == uid["b"]
    res = (
        await push(b, change("journal_entries", row["id"], {}, res["row"]["version"], deleted=True))
    ).json()["results"][0]
    assert res["status"] == "applied", res
    other = await _create(b, d, text="Again")
    res = (
        await push(a, change("journal_entries", other["id"], {}, other["version"], deleted=True))
    ).json()["results"][0]
    assert res["status"] == "applied", res
