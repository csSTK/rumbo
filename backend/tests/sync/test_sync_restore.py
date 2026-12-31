"""'Keep mine' on a row another member deleted: an explicit restore directive brings it back for
everyone; a row that cannot come back is refused with `restore_impossible` (rumbo-vsk.39)."""

from rumbo.budget.fx import get_rate_source
from tests.helpers.budget import OfflineSource
from tests.helpers.sync import _id, _two_user_trip, change, ids, invite, pull, push, seed


async def _editor_pair(make_actor):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    s = await seed(a)
    await invite(a, s["trip"], "b@example.com", "editor")
    return a, b, s


def booking(id, trip, base=None, **data):  # type: ignore[no-untyped-def]
    body = {"trip_id": trip, "type": "train", **data}
    if base is not None:
        body.pop("trip_id")
    return change("bookings", id, body, base)


async def test_restore_brings_back_a_booking_another_member_deleted(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, b, s = await _editor_pair(make_actor)
    bid = _id()
    assert (await push(a, booking(bid, s["trip"], provider="Renfe"))).json()["results"][0][
        "status"
    ] == "applied"
    gone = (await push(b, change("bookings", bid, {}, 1, deleted=True))).json()["results"][0]
    assert gone["row"]["deleted_at"] is not None
    # Without the directive the edit still conflicts with the deletion.
    plain = (await push(a, booking(bid, s["trip"], 1, provider="Mine"))).json()["results"][0]
    assert plain["status"] == "conflict"
    res = (
        await push(
            a, change("bookings", bid, {"provider": "Mine"}, gone["row"]["version"], restore=True)
        )
    ).json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["deleted_at"] is None and res["row"]["provider"] == "Mine"
    assert res["row"]["version"] > gone["row"]["version"]
    live = await pull(b)
    assert bid in ids(live["bookings"])
    row = next(r for r in live["bookings"] if r["id"] == bid)
    assert row["deleted_at"] is None and row["provider"] == "Mine"


async def test_restore_without_other_changes_brings_back_a_wishlist_item(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a, b, s = await _editor_pair(make_actor)
    wid = _id()
    r = await push(a, change("wishlist_items", wid, {"trip_id": s["trip"], "place_id": s["place"]}))
    assert r.json()["results"][0]["status"] == "applied", r.text
    gone = (await push(b, change("wishlist_items", wid, {}, 1, deleted=True))).json()["results"][0]
    res = (
        await push(
            a, change("wishlist_items", wid, {"note": "x"}, gone["row"]["version"], restore=True)
        )
    ).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["deleted_at"] is None
    assert res["row"]["note"] == "x"


async def test_restore_brings_back_a_deleted_stop_at_the_end_of_its_day(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, b, s = await _editor_pair(make_actor)
    gone = (await push(b, change("stops", s["s1"], {}, 1, deleted=True))).json()["results"][0]
    assert gone["row"]["deleted_at"] is not None
    res = (
        await push(
            a, change("stops", s["s1"], {"notes": "mine"}, gone["row"]["version"], restore=True)
        )
    ).json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["deleted_at"] is None and res["row"]["notes"] == "mine"
    body = await pull(b)
    positions = {r["id"]: r["position"] for r in body["stops"] if r["deleted_at"] is None}
    assert set(positions) == {s["s1"], s["s2"]}
    assert positions[s["s2"]] == 0 and positions[s["s1"]] == 1


async def test_restore_of_a_stop_under_a_deleted_day_is_refused(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, b, s = await _editor_pair(make_actor)
    gone = (await push(b, change("stops", s["s1"], {}, 1, deleted=True))).json()["results"][0]
    day = (await pull(a))["days"][0]
    assert (await push(b, change("days", s["day"], {}, day["version"], deleted=True))).json()[
        "results"
    ][0]["status"] == "applied"
    res = (
        await push(
            a, change("stops", s["s1"], {"notes": "mine"}, gone["row"]["version"], restore=True)
        )
    ).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "restore_impossible", res
    body = await pull(b)
    assert all(r["deleted_at"] is not None for r in body["stops"] if r["id"] == s["s1"])


async def test_restore_of_a_day_is_refused_and_on_a_live_row_is_an_ordinary_update(
    make_actor,
) -> None:  # type: ignore[no-untyped-def]
    a, b, s = await _editor_pair(make_actor)
    res = (await push(a, change("days", s["day"], {"title": "x"}, 1, restore=True))).json()[
        "results"
    ][0]
    # A live row: the directive changes nothing about it, it is an ordinary update.
    assert res["status"] == "applied" and res["row"]["title"] == "x"
    gone = (
        await push(b, change("days", s["day"], {}, res["row"]["version"], deleted=True))
    ).json()["results"][0]
    again = (
        await push(
            a, change("days", s["day"], {"title": "y"}, gone["row"]["version"], restore=True)
        )
    ).json()["results"][0]
    assert again["status"] == "rejected" and again["code"] == "restore_impossible", again


async def test_restore_needs_the_update_role_and_a_current_version(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, b, s = await _editor_pair(make_actor)
    c = await make_actor("c@example.com")
    await invite(a, s["trip"], "c@example.com", "viewer")
    bid = _id()
    await push(a, booking(bid, s["trip"]))
    gone = (await push(b, change("bookings", bid, {}, 1, deleted=True))).json()["results"][0]
    denied = (
        await push(
            c, change("bookings", bid, {"provider": "x"}, gone["row"]["version"], restore=True)
        )
    ).json()["results"][0]
    assert denied["status"] == "rejected" and denied["code"] == "forbidden"
    stale = (await push(a, change("bookings", bid, {"provider": "x"}, 1, restore=True))).json()[
        "results"
    ][0]
    assert stale["status"] == "conflict" and stale["row"]["deleted_at"] is not None


async def test_restore_without_a_base_version_or_with_a_delete_is_invalid(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, _b, s = await _editor_pair(make_actor)
    bid = _id()
    r = (
        await push(
            a, change("bookings", bid, {"trip_id": s["trip"], "type": "train"}, restore=True)
        )
    ).json()["results"][0]
    assert r["status"] == "rejected" and r["code"] == "invalid"


def expense(id, trip, uid, base=None, **data):  # type: ignore[no-untyped-def]
    body = {
        "trip_id": trip,
        "paid_by_user_id": uid,
        "category": "food",
        "amount_minor": 1000,
        "currency": "EUR",
        "spent_on": "2027-05-01",
        "split_method": "equal",
        "shares": [{"user_id": uid}],
        **data,
    }
    if base is not None:
        body.pop("trip_id")
    return change("expenses", id, body, base)


async def _uid(db_session, email):  # type: ignore[no-untyped-def]
    from sqlalchemy import select

    from rumbo.auth.models import User

    return str(await db_session.scalar(select(User.id).where(User.email == email)))


async def test_restore_brings_back_an_expense_and_clears_dead_links(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, s = await _editor_pair(make_actor)
    for actor in (a, b):
        actor.app.dependency_overrides[get_rate_source] = OfflineSource
    uid = await _uid(db_session, "a@example.com")
    bid, eid, plain = _id(), _id(), _id()
    await push(a, booking(bid, s["trip"], price_minor=1000, currency="EUR"))
    made = (await push(a, expense(eid, s["trip"], uid, booking_id=bid, day_id=s["day"]))).json()[
        "results"
    ][0]
    assert made["status"] == "applied", made
    await push(a, expense(plain, s["trip"], uid))
    # A plain restore of an expense without links.
    gone = (await push(b, change("expenses", plain, {}, 1, deleted=True))).json()["results"][0]
    res = (
        await push(
            a, change("expenses", plain, {"note": "mine"}, gone["row"]["version"], restore=True)
        )
    ).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["deleted_at"] is None, res
    assert res["row"]["note"] == "mine"
    # Its booking and day are deleted meanwhile: the links are cleared, the expense is back.
    gone = (await push(b, change("expenses", eid, {}, 1, deleted=True))).json()["results"][0]
    assert (await push(b, change("bookings", bid, {}, 1, deleted=True))).json()["results"][0][
        "status"
    ] == "applied"
    day = next(d for d in (await pull(a))["days"] if d["id"] == s["day"])
    assert (await push(b, change("days", s["day"], {}, day["version"], deleted=True))).json()[
        "results"
    ][0]["status"] == "applied"
    res = (await push(a, change("expenses", eid, {}, gone["row"]["version"], restore=True))).json()[
        "results"
    ][0]
    assert res["status"] == "applied", res
    assert res["row"]["deleted_at"] is None
    assert res["row"]["booking_id"] is None and res["row"]["day_id"] is None
    assert eid in ids((await pull(b))["expenses"])


async def test_restore_of_an_expense_whose_booking_was_taken_restores_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, s = await _editor_pair(make_actor)
    for actor in (a, b):
        actor.app.dependency_overrides[get_rate_source] = OfflineSource
    uid = await _uid(db_session, "a@example.com")
    bid, first, second = _id(), _id(), _id()
    await push(a, booking(bid, s["trip"], price_minor=1000, currency="EUR"))
    assert (await push(a, expense(first, s["trip"], uid, booking_id=bid))).json()["results"][0][
        "status"
    ] == "applied"
    gone = (await push(b, change("expenses", first, {}, 1, deleted=True))).json()["results"][0]
    taken = (await push(b, expense(second, s["trip"], uid, booking_id=bid))).json()["results"][0]
    assert taken["status"] == "applied", taken
    res = (
        await push(a, change("expenses", first, {}, gone["row"]["version"], restore=True))
    ).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "restore_impossible", res
    rows = {r["id"]: r for r in (await pull(a))["expenses"]}
    assert rows[first]["deleted_at"] is not None and rows[second]["deleted_at"] is None


async def test_restored_stop_stays_when_the_users_data_is_refused(make_actor) -> None:  # type: ignore[no-untyped-def]
    # The stop's restore commits (its legs are routed), so a refused edit leaves the stop back
    # and is reported as rejected; the client keeps the text.
    a, b, s = await _editor_pair(make_actor)
    gone = (await push(b, change("stops", s["s1"], {}, 1, deleted=True))).json()["results"][0]
    res = (
        await push(
            a,
            change(
                "stops", s["s1"], {"kind": "no_such_kind"}, gone["row"]["version"], restore=True
            ),
        )
    ).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res
    live = {r["id"] for r in (await pull(b))["stops"] if r["deleted_at"] is None}
    assert s["s1"] in live


async def test_restore_by_a_stranger_or_a_removed_member_changes_nothing(  # type: ignore[no-untyped-def]
    make_actor,
) -> None:
    a, b, s = await _editor_pair(make_actor)
    stranger = await make_actor("x@example.com")
    bid = _id()
    await push(a, booking(bid, s["trip"]))
    gone = (await push(b, change("bookings", bid, {}, 1, deleted=True))).json()["results"][0]
    version = gone["row"]["version"]
    res = (
        await push(stranger, change("bookings", bid, {"provider": "x"}, version, restore=True))
    ).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "not_found", res
    removed = await a.delete(
        f"/api/trips/{s['trip']}/members/{(await _member_id(a, s['trip'], 'b@example.com'))}"
    )
    assert removed.status_code in (200, 204), removed.text
    res = (await push(b, change("bookings", bid, {"provider": "x"}, version, restore=True))).json()[
        "results"
    ][0]
    assert res["status"] == "rejected" and res["code"] == "not_found", res
    row = next(r for r in (await pull(a))["bookings"] if r["id"] == bid)
    assert row["deleted_at"] is not None


async def _member_id(actor, trip, email):  # type: ignore[no-untyped-def]
    members = (await actor.get(f"/api/trips/{trip}/members")).json()
    return next(m["user_id"] for m in members if m["email"] == email)


async def test_restore_on_another_members_private_rows_is_refused(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    nid, cid = _id(), _id()
    note = (await push(a, change("private_notes", nid, {"trip_id": t, "text": "secret"}))).json()
    assert note["results"][0]["status"] == "applied", note
    item = (
        await push(
            a, change("checklist_items", cid, {"trip_id": t, "title": "mine", "private": True})
        )
    ).json()["results"][0]
    assert item["status"] == "applied", item
    for table, id_ in (("private_notes", nid), ("checklist_items", cid)):
        res = (
            await push(b, change(table, id_, {"text": "x", "title": "x"}, 1, restore=True))
        ).json()["results"][0]
        assert res["status"] == "rejected" and res["code"] == "not_found", (table, res)
    assert (await pull(a))["private_notes"][0]["text"] == "secret"
