"""Checklist items over sync: roles, conflicts, checking, assignee validation, member removal."""

from sqlalchemy import select, text

from rumbo.checklist.models import ChecklistItem
from tests.helpers.sync import _id, _two_user_trip, change, pull, push
from tests.helpers.sync import ids as row_ids


def item_change(id, trip, base=None, **data):  # type: ignore[no-untyped-def]
    return change("checklist_items", id, {"trip_id": trip, "title": "Passport", **data}, base)


async def _create(actor, trip, **data):  # type: ignore[no-untyped-def]
    res = (await push(actor, item_change(_id(), trip, **data))).json()["results"][0]
    assert res["status"] == "applied", res
    return res["row"]


async def test_push_and_pull_for_all_members(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    c = a  # owner
    row = await _create(b, t, category="documents")
    assert row["position"] == 0 and row["checked_at"] is None and row["category"] == "documents"
    viewer = await make_actor("c@example.com")
    for actor in (a, b, viewer, c):
        assert row_ids((await pull(actor))["checklist_items"]) == {row["id"]}


async def test_positions_append_and_insert(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    first = await _create(a, t, title="One")
    second = await _create(a, t, title="Two")
    inserted = await _create(a, t, title="Zero", position=0)
    assert (first["position"], second["position"], inserted["position"]) == (0, 1, 0)
    rows = {r["title"]: r["position"] for r in (await pull(a))["checklist_items"]}
    assert rows == {"Zero": 0, "One": 1, "Two": 2}


async def test_viewer_cannot_write(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    viewer = await make_actor("c@example.com")
    res = (await push(viewer, item_change(_id(), t))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "forbidden", res
    row = await _create(a, t)
    res = (await push(viewer, item_change(row["id"], t, row["version"], title="X"))).json()[
        "results"
    ][0]
    assert res["status"] == "rejected" and res["code"] == "forbidden", res
    res = (
        await push(viewer, change("checklist_items", row["id"], {}, row["version"], deleted=True))
    ).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "forbidden", res


async def test_stranger_cannot_write(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    _, _, t, _ = await _two_user_trip(make_actor, db_session)
    d = await make_actor("d@example.com")
    res = (await push(d, item_change(_id(), t))).json()["results"][0]
    assert res["status"] == "rejected", res
    assert (await pull(d))["checklist_items"] == []


async def test_title_validation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    for title in ("", "   ", "x" * 201):
        res = (await push(a, item_change(_id(), t, title=title))).json()["results"][0]
        assert res["status"] == "rejected" and res["code"] == "invalid", (title, res)
    res = (await push(a, item_change(_id(), t, category="c" * 51))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res
    ok = await _create(a, t, title="  Sunscreen  ")
    assert ok["title"] == "Sunscreen"
    row = ok
    res = (await push(a, item_change(row["id"], t, row["version"], title=" "))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res


async def test_update_conflict_and_noop(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _create(a, t)
    same = (await push(a, item_change(row["id"], t, row["version"]))).json()["results"][0]
    assert same["status"] == "applied" and same["row"]["version"] == row["version"]
    upd = (await push(b, item_change(row["id"], t, row["version"], title="Visa"))).json()[
        "results"
    ][0]
    assert upd["status"] == "applied" and upd["row"]["version"] == row["version"] + 1
    stale = (await push(a, item_change(row["id"], t, row["version"], title="Old"))).json()[
        "results"
    ][0]
    assert stale["status"] == "conflict" and stale["row"]["title"] == "Visa"


async def test_check_sets_checker_and_uncheck_clears(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    row = await _create(a, t)
    checked = (
        await push(b, item_change(row["id"], t, row["version"], checked_at="2027-01-01T00:00:00Z"))
    ).json()["results"][0]["row"]
    assert checked["checked_at"] is not None
    assert checked["checked_by_user_id"] == uid["b"]
    # The client's timestamp and checker are not trusted.
    assert not checked["checked_at"].startswith("2027")
    forged = (
        await push(
            a,
            item_change(
                checked["id"],
                t,
                checked["version"],
                checked_by_user_id=uid["c"],
                title="Passport 2",
            ),
        )
    ).json()["results"][0]["row"]
    assert forged["checked_by_user_id"] == uid["b"]
    # Checking an already checked item keeps the first checker.
    again = (
        await push(
            a,
            item_change(
                row["id"],
                t,
                forged["version"],
                title="Passport 2",
                checked_at="2027-02-02T00:00:00Z",
            ),
        )
    ).json()["results"][0]["row"]
    assert again["checked_by_user_id"] == uid["b"] and again["version"] == forged["version"]
    unchecked = (
        await push(
            a, item_change(row["id"], t, again["version"], title="Passport 2", checked_at=None)
        )
    ).json()["results"][0]["row"]
    assert unchecked["checked_at"] is None and unchecked["checked_by_user_id"] is None


async def test_create_checked_sets_checker(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    row = await _create(a, t, checked_at="2027-01-01T00:00:00Z")
    assert row["checked_at"] is not None and row["checked_by_user_id"] == uid["a"]


async def test_create_retry_is_idempotent(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    i = _id()
    body = item_change(i, t, checked_at="2027-01-01T00:00:00Z")
    first = (await push(a, body)).json()["results"][0]
    again = (await push(a, body)).json()["results"][0]
    assert again["status"] == "applied" and again["row"]["version"] == first["row"]["version"]
    other = (await push(a, item_change(i, t, title="Different"))).json()["results"][0]
    assert other["status"] == "conflict"


async def test_assignee_must_be_member(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    d = await make_actor("d@example.com")
    from rumbo.auth.models import User

    outsider = str(await db_session.scalar(select(User.id).where(User.email == "d@example.com")))
    res = (await push(a, item_change(_id(), t, assignee_user_id=outsider))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res
    res = (await push(a, item_change(_id(), t, assignee_user_id="nope"))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res
    row = await _create(a, t, assignee_user_id=uid["b"])
    assert row["assignee_user_id"] == uid["b"]
    res = (
        await push(a, item_change(row["id"], t, row["version"], assignee_user_id=outsider))
    ).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res
    cleared = (
        await push(a, item_change(row["id"], t, row["version"], assignee_user_id=None))
    ).json()["results"][0]["row"]
    assert cleared["assignee_user_id"] is None
    assert d is not None and b is not None


async def test_delete_soft_and_positions_close(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    one = await _create(a, t, title="1")
    two = await _create(a, t, title="2")
    three = await _create(a, t, title="3")
    d = (
        await push(a, change("checklist_items", two["id"], {}, two["version"], deleted=True))
    ).json()["results"][0]
    assert d["status"] == "applied" and d["row"]["deleted_at"] is not None
    live = {
        r["title"]: r["position"]
        for r in (await pull(a))["checklist_items"]
        if r["deleted_at"] is None
    }
    assert live == {"1": 0, "3": 1}
    # Deleting again is a no-op.
    d2 = (
        await push(a, change("checklist_items", two["id"], {}, two["version"], deleted=True))
    ).json()["results"][0]
    assert d2["status"] == "applied"
    assert one and three


async def test_item_cannot_move_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _create(a, t)
    res = (await push(a, item_change(row["id"], _id(), row["version"]))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res


async def test_member_removal_clears_assignments(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    live = await _create(a, t, title="Live", assignee_user_id=uid["b"])
    gone = await _create(a, t, title="Gone", assignee_user_id=uid["b"], position=1)
    other = await _create(a, t, title="Other", assignee_user_id=uid["a"])
    await push(a, change("checklist_items", gone["id"], {}, gone["version"], deleted=True))
    since = (await pull(a))["cursor"]
    r = await a.delete(f"/api/trips/{t}/members/{uid['b']}")
    assert r.status_code == 204, r.text
    # Production removes the member in its own later transaction; the shared test transaction
    # would otherwise leave updated_at at its frozen now(), older than the pull cursor.
    await db_session.execute(
        text("UPDATE checklist_items SET updated_at = clock_timestamp() WHERE trip_id = :t"),
        {"t": t},
    )
    await db_session.commit()
    db_session.expire_all()
    rows = {i.id: i for i in (await db_session.scalars(select(ChecklistItem))).all()}
    assert all(str(i.assignee_user_id) != uid["b"] for i in rows.values())
    pulled = {r["id"]: r for r in (await pull(a, since))["checklist_items"]}
    assert pulled[live["id"]]["assignee_user_id"] is None
    assert pulled[live["id"]]["version"] == live["version"] + 1
    assert gone["id"] in pulled and pulled[gone["id"]]["assignee_user_id"] is None
    assert pulled[other["id"]]["assignee_user_id"] == uid["a"]


async def test_leave_clears_own_assignments(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    row = await _create(a, t, assignee_user_id=uid["b"])
    r = await b.delete(f"/api/trips/{t}/members/{uid['b']}")
    assert r.status_code == 204, r.text
    after = (await pull(a))["checklist_items"][0]
    assert after["id"] == row["id"] and after["assignee_user_id"] is None


async def test_quantity_syncs_both_ways_and_null_means_none(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    plain = await _create(a, t, title="Passport")
    assert plain["quantity"] is None
    row = await _create(a, t, title="Socks", quantity=5)
    assert row["quantity"] == 5
    pulled = {r["title"]: r["quantity"] for r in (await pull(b))["checklist_items"]}
    assert pulled == {"Passport": None, "Socks": 5}
    upd = (await push(b, item_change(row["id"], t, row["version"], quantity=12))).json()["results"][
        0
    ]
    assert upd["status"] == "applied" and upd["row"]["quantity"] == 12
    cleared = (
        await push(a, item_change(row["id"], t, upd["row"]["version"], quantity=None))
    ).json()["results"][0]
    assert cleared["status"] == "applied" and cleared["row"]["quantity"] is None


async def test_quantity_outside_range_is_rejected(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    for qty in (0, -1, 1000, "3"):
        res = (await push(a, item_change(_id(), t, quantity=qty))).json()["results"][0]
        assert res["status"] == "rejected" and res["code"] == "invalid", (qty, res)
    row = await _create(a, t, quantity=999)
    assert row["quantity"] == 999
    res = (await push(a, item_change(row["id"], t, row["version"], quantity=0))).json()["results"][
        0
    ]
    assert res["status"] == "rejected" and res["code"] == "invalid", res


async def test_update_without_quantity_keeps_stored_quantity(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _create(a, t, title="Socks", quantity=4)
    res = (await push(a, item_change(row["id"], t, row["version"], title="Wool socks"))).json()[
        "results"
    ][0]
    assert res["status"] == "applied"
    assert res["row"]["title"] == "Wool socks" and res["row"]["quantity"] == 4
