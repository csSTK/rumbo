"""Checklist items over sync: roles, conflicts, checking, assignee validation, member removal."""

import importlib.util
import json
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime
from pathlib import Path

import pytest
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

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
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    await make_actor("d@example.com")  # a real user who is not a member of the trip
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
    for qty in (0, -1, 1000, "3", True, 5.0):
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


# --- private items ---


async def _private(actor, trip, **data):  # type: ignore[no-untyped-def]
    return await _create(actor, trip, private=True, **data)


def _upd(row, trip, **data):  # type: ignore[no-untyped-def]
    return change("checklist_items", row["id"], {"trip_id": trip, **data}, row["version"])


async def test_private_item_is_pulled_only_by_its_owner(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    viewer = await make_actor("c@example.com")
    shared = await _create(a, t, title="Shared")
    mine = await _private(b, t, title="Secret")
    assert mine["private"] is True and mine["private_user_id"] == uid["b"]
    assert mine["assignee_user_id"] == uid["b"]
    assert row_ids((await pull(b))["checklist_items"]) == {shared["id"], mine["id"]}
    for actor in (a, viewer):
        assert row_ids((await pull(actor))["checklist_items"]) == {shared["id"]}
        assert row_ids((await pull(actor, full_trips=t))["checklist_items"]) == {shared["id"]}


async def test_client_private_user_id_is_ignored(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    row = await _create(b, t, private_user_id=uid["a"])
    assert row["private_user_id"] is None
    row = await _private(b, t, title="Own", private_user_id=uid["a"])
    assert row["private_user_id"] == uid["b"]
    res = (await push(b, _upd(row, t, private_user_id=None))).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["private_user_id"] == uid["b"]


async def test_private_create_cannot_assign_someone_else(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    _, b, t, uid = await _two_user_trip(make_actor, db_session)
    res = (await push(b, item_change(_id(), t, private=True, assignee_user_id=uid["a"]))).json()[
        "results"
    ][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res
    ok = await _private(b, t, assignee_user_id=uid["b"])
    assert ok["assignee_user_id"] == uid["b"]


async def test_private_item_cannot_be_reassigned(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    _, b, t, uid = await _two_user_trip(make_actor, db_session)
    row = await _private(b, t)
    for assignee in (uid["a"], None):
        res = (await push(b, _upd(row, t, assignee_user_id=assignee))).json()["results"][0]
        assert res["status"] == "rejected" and res["code"] == "invalid", res


async def test_shared_to_private_sends_a_blank_tombstone_to_others(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    row = await _create(b, t, title="Diary", assignee_user_id=uid["a"])
    since = (await pull(a))["cursor"]
    await db_session.execute(text("SELECT pg_sleep(0.01)"))
    res = (await push(b, _upd(row, t, private=True))).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["private"] is True, res
    assert res["row"]["assignee_user_id"] == uid["b"]
    await db_session.execute(
        text("UPDATE checklist_items SET updated_at = clock_timestamp() WHERE trip_id = :t"),
        {"t": t},
    )
    await db_session.commit()
    theirs = (await pull(a, since))["checklist_items"]
    assert [r["id"] for r in theirs] == [row["id"]]
    assert theirs[0]["deleted_at"] is not None
    assert theirs[0]["title"] == "" and theirs[0]["private"] is False
    assert theirs[0]["assignee_user_id"] is None
    assert [r["title"] for r in (await pull(b, since))["checklist_items"]] == ["Diary"]


async def test_blanked_row_has_neutral_position_and_keeps_version(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    # The blanked row of a shared item that turned private tells the other members nothing about
    # the owner's private list: its position is neutral, while version and updated_at stay.
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    await _create(a, t, title="First", position=0)
    await _create(a, t, title="Second", position=1)
    await _private(b, t, title="Secret")  # b's private list holds one item: the Diary slot is 1
    row = await _create(b, t, title="Diary", assignee_user_id=uid["a"])
    assert row["position"] == 2, row
    since = (await pull(a))["cursor"]
    await db_session.execute(text("SELECT pg_sleep(0.01)"))
    res = (await push(b, _upd(row, t, private=True))).json()["results"][0]
    assert res["status"] == "applied", res
    await db_session.execute(
        text("UPDATE checklist_items SET updated_at = clock_timestamp() WHERE id = :i"),
        {"i": uuid.UUID(row["id"])},
    )
    await db_session.commit()
    item_id = uuid.UUID(row["id"])
    stored = (
        await db_session.scalars(select(ChecklistItem).where(ChecklistItem.id == item_id))
    ).one()
    theirs = (await pull(a, since))["checklist_items"]
    assert [r["id"] for r in theirs] == [row["id"]]
    assert theirs[0]["deleted_at"] is not None and theirs[0]["title"] == ""
    assert theirs[0]["position"] == 0, theirs[0]
    assert theirs[0]["version"] == stored.version, theirs[0]
    assert datetime.fromisoformat(theirs[0]["updated_at"]) == stored.updated_at, theirs[0]


async def test_private_to_shared_appears_for_others(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    row = await _private(b, t, title="Sunscreen")
    since = (await pull(a))["cursor"]
    res = (await push(b, _upd(row, t, private=False))).json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["private"] is False and res["row"]["assignee_user_id"] == uid["b"]
    await db_session.execute(
        text("UPDATE checklist_items SET updated_at = clock_timestamp() WHERE trip_id = :t"),
        {"t": t},
    )
    await db_session.commit()
    rows = (await pull(a, since))["checklist_items"]
    assert [(r["title"], r["deleted_at"]) for r in rows] == [("Sunscreen", None)]


async def test_viewer_manages_own_private_items_but_not_shared_ones(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    viewer = await make_actor("c@example.com")
    shared = await _create(a, t)
    mine = await _private(viewer, t, title="Meds")
    assert mine["private_user_id"] == uid["c"]
    res = await push(viewer, _upd(mine, t, title="Meds 2", checked_at="2024-01-01T00:00:00Z"))
    row = res.json()["results"][0]
    assert row["status"] == "applied" and row["row"]["checked_at"] is not None, row
    # shared items and sharing an own item stay editor-only
    for ch in (
        item_change(_id(), t),
        _upd(shared, t, title="X"),
        change("checklist_items", shared["id"], {}, shared["version"], deleted=True),
        _upd(row["row"], t, private=False),
    ):
        res = (await push(viewer, ch)).json()["results"][0]
        assert res["status"] == "rejected" and res["code"] == "forbidden", res
    res = (await push(viewer, _upd(shared, t, private=True))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "forbidden", res
    after = {r["id"]: r for r in (await pull(a))["checklist_items"]}
    assert after[shared["id"]]["private"] is False
    assert after[shared["id"]]["version"] == shared["version"]
    gone = change("checklist_items", mine["id"], {}, row["row"]["version"], deleted=True)
    res = (await push(viewer, gone)).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["deleted_at"] is not None, res


async def test_foreign_private_item_is_not_found_for_update_and_delete(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _private(b, t)
    ghost = {"id": _id(), "version": 1}
    results = []
    for ch in (
        _upd(row, t, title="Hacked"),
        change("checklist_items", row["id"], {}, row["version"], deleted=True),
        _upd(ghost, t, title="Hacked"),
        change("checklist_items", ghost["id"], {}, 1, deleted=True),
    ):
        results.append((await push(a, ch)).json()["results"][0])
    assert [(r["status"], r["code"]) for r in results] == [("rejected", "not_found")] * 4
    assert results[0]["message"].replace(row["id"], "") == results[2]["message"]
    after = (await pull(b))["checklist_items"][0]
    assert after["title"] == "Passport" and after["deleted_at"] is None


async def test_create_with_a_foreign_private_id_does_not_reveal_it(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _private(b, t)
    res = (await push(a, item_change(row["id"], t))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid" and res.get("row") is None


async def test_removal_blanks_and_deletes_the_members_private_items(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    shared = await _create(a, t, title="Shared", position=0)
    live = await _private(b, t, title="Secret")
    old = await _private(b, t, title="Old")
    await push(b, change("checklist_items", old["id"], {}, old["version"], deleted=True))
    r = await a.delete(f"/api/trips/{t}/members/{uid['b']}")
    assert r.status_code == 204, r.text
    db_session.expire_all()
    rows = {str(i.id): i for i in (await db_session.scalars(select(ChecklistItem))).all()}
    for key in (live["id"], old["id"]):
        i = rows[key]
        assert i.deleted_at is not None and i.private_user_id is None and i.assignee_user_id is None
        assert i.title == ""
    assert rows[shared["id"]].deleted_at is None and rows[shared["id"]].position == 0


async def _departure_pull(make_actor, db_session, *, leave: bool, delta: bool):  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    never = await _private(b, t, title="Never shared")
    once = await _create(b, t, title="Once shared", position=0)
    await push(b, item_change(once["id"], t, once["version"], private=True))
    since = (await pull(a))["cursor"] if delta else None
    await db_session.execute(text("SELECT pg_sleep(0.01)"))
    actor = b if leave else a
    r = await actor.delete(f"/api/trips/{t}/members/{uid['b']}")
    assert r.status_code == 204, r.text
    await db_session.execute(  # the shared test transaction freezes now(); a real change is later
        text("UPDATE checklist_items SET updated_at = clock_timestamp() WHERE trip_id = :t"),
        {"t": t},
    )
    await db_session.commit()
    return never, once, row_ids((await pull(a, since))["checklist_items"])


@pytest.mark.parametrize("leave", [False, True])
@pytest.mark.parametrize("delta", [False, True])
async def test_departure_sends_no_tombstone_for_never_shared_private_items(  # type: ignore[no-untyped-def]
    make_actor, db_session, leave, delta
) -> None:
    never, once, ids = await _departure_pull(make_actor, db_session, leave=leave, delta=delta)
    assert never["id"] not in ids


@pytest.mark.parametrize("leave", [False, True])
async def test_departure_still_tombstones_ever_shared_private_items(  # type: ignore[no-untyped-def]
    make_actor, db_session, leave
) -> None:
    never, once, ids = await _departure_pull(make_actor, db_session, leave=leave, delta=True)
    assert once["id"] in ids


@pytest.mark.parametrize("delta", [False, True])
async def test_owner_still_pulls_own_deleted_never_shared_private_item(  # type: ignore[no-untyped-def]
    make_actor, db_session, delta
) -> None:
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _private(b, t, title="Mine")
    since = (await pull(b))["cursor"] if delta else None
    await db_session.execute(text("SELECT pg_sleep(0.01)"))
    res = (
        await push(b, change("checklist_items", row["id"], {}, row["version"], deleted=True))
    ).json()
    assert res["results"][0]["status"] == "applied", res
    await db_session.execute(  # the shared test transaction freezes now(); a real delete is later
        text("UPDATE checklist_items SET updated_at = clock_timestamp() WHERE trip_id = :t"),
        {"t": t},
    )
    await db_session.commit()
    rows = {r["id"]: r for r in (await pull(b, since))["checklist_items"]}
    assert rows[row["id"]]["deleted_at"]
    assert row["id"] not in row_ids((await pull(a, since))["checklist_items"])


async def test_leaving_deletes_the_members_private_items(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    mine = await _private(b, t, title="Secret")
    r = await b.delete(f"/api/trips/{t}/members/{uid['b']}")
    assert r.status_code == 204, r.text
    rows = (await pull(a))["checklist_items"]
    assert rows == [] or all(r["title"] == "" and r["deleted_at"] for r in rows)
    db_session.expire_all()
    item = await db_session.get(ChecklistItem, __import__("uuid").UUID(mine["id"]))
    assert item is not None and item.deleted_at is not None and item.title == ""


async def test_private_item_created_after_the_cursor_sends_no_tombstone(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    since = (await pull(a))["cursor"]
    await db_session.execute(text("SELECT pg_sleep(0.01)"))
    row = await _private(b, t, title="Never shared")
    await db_session.execute(
        text(  # the shared test transaction freezes now(); a real create commits after the cursor
            "UPDATE checklist_items SET created_at = clock_timestamp(),"
            " updated_at = clock_timestamp() WHERE trip_id = :t"
        ),
        {"t": t},
    )
    await db_session.commit()
    assert row["id"] not in row_ids((await pull(a, since))["checklist_items"])


async def test_edit_of_a_never_shared_private_item_sends_others_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _private(b, t, title="Diary")
    # the owner's item is older than a's cursor, then the owner renames and checks it
    await db_session.execute(
        text("UPDATE checklist_items SET created_at = created_at - interval '1 hour'")
    )
    await db_session.commit()
    since = (await pull(a))["cursor"]
    await db_session.execute(text("SELECT pg_sleep(0.01)"))
    for change_data in ({"title": "Diary 2"}, {"checked_at": "2026-01-01T00:00:00Z"}):
        res = (await push(b, _upd(row, t, **change_data))).json()["results"][0]
        assert res["status"] == "applied", res
        row = res["row"]
    await db_session.execute(
        text("UPDATE checklist_items SET updated_at = clock_timestamp() WHERE trip_id = :t"),
        {"t": t},
    )
    await db_session.commit()
    assert (await pull(a, since))["checklist_items"] == []
    assert row["id"] in row_ids((await pull(b, since))["checklist_items"])


async def test_item_shared_once_then_private_again_is_tombstoned_after_a_later_edit(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _private(b, t, title="Diary")
    res = (await push(b, _upd(row, t, private=False))).json()["results"][0]
    res = (await push(b, _upd(res["row"], t, private=True))).json()["results"][0]
    assert res["status"] == "applied", res
    await db_session.execute(
        text("UPDATE checklist_items SET created_at = created_at - interval '1 hour'")
    )
    await db_session.commit()
    since = (await pull(a))["cursor"]
    await db_session.execute(text("SELECT pg_sleep(0.01)"))
    res = (await push(b, _upd(res["row"], t, title="Diary 2"))).json()["results"][0]
    assert res["status"] == "applied", res
    await db_session.execute(
        text("UPDATE checklist_items SET updated_at = clock_timestamp() WHERE trip_id = :t"),
        {"t": t},
    )
    await db_session.commit()
    theirs = (await pull(a, since))["checklist_items"]
    assert [(r["id"], r["title"]) for r in theirs] == [(row["id"], "")]
    assert theirs[0]["deleted_at"] is not None


async def test_ever_shared_marker_is_server_set_and_not_exposed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    forged = await push(b, item_change(_id(), t, title="Mine", private=True, ever_shared=True))
    assert forged.json()["results"][0]["status"] == "rejected"
    row = await _create(a, t, title="Shared")
    mine = await _private(b, t, title="Mine")
    assert "ever_shared" not in row and "ever_shared" not in mine
    uuid_ = __import__("uuid").UUID
    shared_item = await db_session.get(ChecklistItem, uuid_(row["id"]))
    private_item = await db_session.get(ChecklistItem, uuid_(mine["id"]))
    assert shared_item is not None and shared_item.ever_shared is True
    assert private_item is not None and private_item.ever_shared is False
    res = (await push(b, _upd(mine, t, private=False))).json()["results"][0]
    assert res["status"] == "applied" and "ever_shared" not in res["row"]
    await db_session.refresh(private_item)
    assert private_item.ever_shared is True
    res = (await push(b, _upd(res["row"], t, private=True))).json()["results"][0]
    await db_session.refresh(private_item)
    assert private_item.private_user_id is not None and private_item.ever_shared is True


async def test_item_pulled_within_the_overlap_then_made_private_is_tombstoned(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _create(b, t, title="Diary")
    since = (await pull(a))["cursor"]  # right after the create: inside the 2 s overlap
    res = (await push(b, _upd(row, t, private=True))).json()["results"][0]
    assert res["status"] == "applied", res
    await db_session.execute(
        text("UPDATE checklist_items SET updated_at = clock_timestamp() WHERE trip_id = :t"),
        {"t": t},
    )
    await db_session.commit()
    theirs = (await pull(a, since))["checklist_items"]
    assert [(r["id"], r["title"]) for r in theirs] == [(row["id"], "")]
    assert theirs[0]["deleted_at"] is not None


@asynccontextmanager
async def _open_transaction(database_url: str) -> AsyncIterator[None]:
    """A second database session with a transaction open: it holds the pull cursor back."""
    engine = create_async_engine(database_url, poolclass=NullPool)
    try:
        async with engine.connect() as connection:
            await connection.execute(text("SELECT 1"))
            yield
    finally:
        await engine.dispose()


async def test_item_made_private_is_tombstoned_when_an_open_transaction_held_the_cursor(  # type: ignore[no-untyped-def]
    make_actor, db_session, database_url
) -> None:
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    async with _open_transaction(database_url):
        row = await _create(b, t, title="Diary")
        await db_session.execute(  # the shared test transaction freezes now(); a real create
            text(  # starts after the open transaction
                "UPDATE checklist_items SET created_at = clock_timestamp(),"
                " updated_at = clock_timestamp() WHERE trip_id = :t"
            ),
            {"t": t},
        )
        await db_session.commit()
        first = await pull(a)
        (seen,) = first["checklist_items"]
        assert seen["title"] == "Diary"
        assert datetime.fromisoformat(first["cursor"]) < datetime.fromisoformat(seen["created_at"])
        res = (await push(b, _upd(row, t, private=True))).json()["results"][0]
        assert res["status"] == "applied", res
        await db_session.execute(
            text("UPDATE checklist_items SET updated_at = clock_timestamp() WHERE trip_id = :t"),
            {"t": t},
        )
        await db_session.commit()
        theirs = (await pull(a, first["cursor"]))["checklist_items"]
    assert [(r["id"], r["title"]) for r in theirs] == [(row["id"], "")]
    assert theirs[0]["deleted_at"] is not None


async def test_item_created_and_made_private_between_two_pulls_leaks_no_content(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    since = (await pull(a))["cursor"]
    row = await _create(
        b,
        t,
        title="Diary",
        category="documents",
        quantity=3,
        assignee_user_id=uid["a"],
        checked_at="2026-01-01T00:00:00Z",
    )
    res = (await push(b, _upd(row, t, private=True))).json()["results"][0]
    assert res["status"] == "applied", res
    await db_session.execute(  # both writes happen after a's pull
        text(
            "UPDATE checklist_items SET created_at = clock_timestamp(),"
            " updated_at = clock_timestamp() WHERE trip_id = :t"
        ),
        {"t": t},
    )
    await db_session.commit()
    body = await pull(a, since)
    assert "Diary" not in json.dumps(body)
    blanked = ("category", "quantity", "assignee_user_id", "checked_at", "checked_by_user_id")
    for item in body["checklist_items"]:
        assert item["id"] == row["id"] and item["deleted_at"] is not None
        assert item["title"] == "" and item["private_user_id"] is None
        assert [item[key] for key in blanked] == [None] * len(blanked)


async def test_known_category_labels_are_stored_as_keys(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    row = await _create(a, t, category="Kleidung")
    assert row["category"] == "clothes"
    custom = await _create(a, t, title="Fins", category="Surf gear")
    assert custom["category"] == "Surf gear"
    res = (await push(a, item_change(row["id"], t, row["version"], category="Toiletries"))).json()
    assert res["results"][0]["row"]["category"] == "toiletries"


# --- separate position spaces: shared per trip, private per owner ---


async def _stamps(db_session):  # type: ignore[no-untyped-def]
    rows = await db_session.scalars(select(ChecklistItem).execution_options(populate_existing=True))
    return {r.id: (r.version, r.updated_at, r.position) for r in rows}


async def _live_positions(actor):  # type: ignore[no-untyped-def]
    rows = (await pull(actor))["checklist_items"]
    return {r["title"]: r["position"] for r in rows if r["deleted_at"] is None and r["title"]}


async def test_private_items_have_their_own_position_sequence(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    await _create(a, t, title="S0")
    await _private(b, t, title="B0")
    await _create(a, t, title="S1")
    await _private(b, t, title="B1")
    await _private(a, t, title="A0")
    assert await _live_positions(b) == {"S0": 0, "S1": 1, "B0": 0, "B1": 1}
    assert await _live_positions(a) == {"S0": 0, "S1": 1, "A0": 0}


async def test_private_writes_leave_other_rows_untouched(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    shared = [await _create(a, t, title=f"S{i}") for i in range(3)]
    other = [await _private(a, t, title=f"A{i}") for i in range(2)]
    mine0 = await _private(b, t, title="B0")
    await _private(b, t, title="B1")
    mine2 = await _private(b, t, title="B2")
    frozen = await _stamps(db_session)
    untouched = {uuid.UUID(r["id"]) for r in shared + other}

    await _private(b, t, title="B3", position=0)
    after_add = await _stamps(db_session)
    assert all(after_add[i] == frozen[i] for i in untouched)

    fresh = {r["id"]: r for r in (await pull(b))["checklist_items"]}  # B3 shifted the others
    res = (await push(b, _upd(fresh[mine2["id"]], t, position=0))).json()["results"][0]
    assert res["status"] == "applied", res
    fresh = {r["id"]: r for r in (await pull(b))["checklist_items"]}
    mine0 = fresh[mine0["id"]]
    res = (
        await push(b, change("checklist_items", mine0["id"], {}, mine0["version"], deleted=True))
    ).json()["results"][0]
    assert res["status"] == "applied", res
    after = await _stamps(db_session)
    assert all(after[i] == frozen[i] for i in untouched)
    assert await _live_positions(b) == {"S0": 0, "S1": 1, "S2": 2, "B2": 0, "B3": 1, "B1": 2}


async def test_private_toggle_moves_between_position_spaces(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    await _create(a, t, title="S0")
    mid = await _create(a, t, title="S1")
    await _create(a, t, title="S2")
    await _private(b, t, title="B0")
    res = (await push(b, _upd(mid, t, private=True))).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["position"] == 1, res
    assert await _live_positions(b) == {"S0": 0, "S2": 1, "B0": 0, "S1": 1}
    res = (await push(b, _upd(res["row"], t, private=False))).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["position"] == 2, res
    assert await _live_positions(b) == {"S0": 0, "S2": 1, "S1": 2, "B0": 0}


async def test_backfill_delivers_blank_tombstone_for_removed_owner_item(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    path = (
        Path(__file__).parents[2]
        / "migrations/versions/20261208_0069_checklist_ever_shared_backfill.py"
    )
    spec = importlib.util.spec_from_file_location("mig_0069", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    row = await _create(b, t, title="Diary", assignee_user_id=uid["b"])
    # the state 0054 left behind: shared once, then private, owner removed (blanked), flag false
    await db_session.execute(
        text(
            "UPDATE checklist_items SET title = '', private_user_id = NULL, "
            "assignee_user_id = NULL, deleted_at = now(), ever_shared = false, "
            "created_at = '2026-11-10T00:00:00+00' WHERE trip_id = :t"
        ),
        {"t": t},
    )
    await db_session.commit()
    since = (await pull(a))["cursor"]
    assert row["id"] not in row_ids((await pull(a, since))["checklist_items"])
    # the fixture session keeps one long transaction, so now() would predate the cursor
    await db_session.execute(text(module.BACKFILL_SQL.replace("now()", "clock_timestamp()")))
    await db_session.commit()
    theirs = {r["id"]: r for r in (await pull(a, since))["checklist_items"]}
    assert theirs[row["id"]]["deleted_at"] is not None and theirs[row["id"]]["title"] == ""
