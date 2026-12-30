"""The undo plan returned by a confirm: pushing it through the sync API reverts the ops."""

import uuid

from sqlalchemy import select

from rumbo.bookings.models import Booking
from rumbo.checklist.models import ChecklistItem
from tests.assistant.test_partial_confirm import confirm_url, days_of, store_proposal
from tests.assistant.test_stays import _add as add_stay_op
from tests.assistant.test_stays import _propose_ops, _skeleton_chat
from tests.assistant.test_transport_tools import _chat as transport_chat
from tests.assistant.test_transport_tools import _propose as propose_transport
from tests.assistant.test_transport_tools import _train, _two_stays
from tests.helpers.assistant import setup_chat


async def confirm(a, db, sid, ops, indexes=None):  # type: ignore[no-untyped-def]
    mid = await store_proposal(db, sid, ops)
    r = await a.post(confirm_url(mid), {"op_indexes": indexes} if indexes else None)
    assert r.status_code == 200, r.text
    return r.json()["proposal_applied"]


async def undo(a, applied) -> list[dict]:  # type: ignore[no-untyped-def,type-arg]
    """Pushes the undo changes through the sync API; every change must be applied."""
    assert applied["undo"], applied
    # The sync push orders by table (days before stops), so a day pointing at a stop created in
    # the same push is rejected: the overnight link goes in a second push. This mirrors the client's
    # two rounds (shared/offline/sync.ts defers it and queues a follow-up update).
    plan = applied["undo"]
    later = [c for c in plan if c["table"] == "days" and "overnight_stop_id" in c["data"]]
    results = []
    for batch in ([c for c in plan if c not in later], later):
        if not batch:
            continue
        r = await a.post("/api/sync", {"changes": batch})
        assert r.status_code == 200, r.text
        results += r.json()["results"]
    assert [x["status"] for x in results] == ["applied"] * len(results), results
    return results


def shape(days) -> list:  # type: ignore[no-untyped-def,type-arg]
    """Titles and stops (place, kind, times, notes, duration) per day, without ids."""
    return [
        (
            d["title"],
            d["lodging_id"] is not None,
            [
                (
                    s["place_id"],
                    s["kind"],
                    s["planned_arrival"],
                    s["planned_departure"],
                    s["notes"],
                    s["duration_minutes"],
                )
                for s in d["stops"]
            ],
        )
        for d in days
    ]


async def test_undo_of_add_stop_deletes_the_created_stop(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    before = await days_of(a, tid)
    op = {"op": "add_stop", "day_id": d1["id"], "place_id": str(place.id), "position": 0}
    applied = await confirm(a, db_session, sid, [op])
    assert len((await days_of(a, tid))[0]["stops"]) == 2
    await undo(a, applied)
    assert shape(await days_of(a, tid)) == shape(before)
    assert [s["id"] for s in (await days_of(a, tid))[0]["stops"]] == [s1["id"]]


async def test_undo_of_remove_stop_recreates_it_with_its_data(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    patch = {
        "kind": "sight",
        "planned_arrival": "09:00:00",
        "planned_departure": "10:30:00",
        "notes": "Buy tickets",
        "duration_minutes": 90,
    }
    assert (await a.patch(f"/api/trips/{tid}/stops/{s1['id']}", patch)).status_code == 200
    second = await a.post(f"/api/trips/{tid}/days/{d1['id']}/stops", {"place_id": str(place.id)})
    assert second.status_code == 201, second.text
    before = await days_of(a, tid)
    applied = await confirm(a, db_session, sid, [{"op": "remove_stop", "stop_id": s1["id"]}])
    assert len((await days_of(a, tid))[0]["stops"]) == 1
    await undo(a, applied)
    after = await days_of(a, tid)
    assert shape(after) == shape(before)
    assert after[0]["stops"][0]["id"] != s1["id"]  # recreated under a new id


async def test_undo_of_move_stop_moves_it_back(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    extra = await a.post(f"/api/trips/{tid}/days/{d1['id']}/stops", {"place_id": str(place.id)})
    assert extra.status_code == 201, extra.text
    before = await days_of(a, tid)
    op = {"op": "move_stop", "stop_id": s1["id"], "day_id": d2["id"], "position": 0}
    applied = await confirm(a, db_session, sid, [op])
    moved = await days_of(a, tid)
    assert [s["id"] for s in moved[1]["stops"]] == [s1["id"]]
    moves = [c for c in applied["undo"] if c["id"] == s1["id"]]
    assert len(moves) == 1 and set(moves[0]["data"]) == {"day_id", "position"}
    await undo(a, applied)
    after = await days_of(a, tid)
    assert [[s["id"] for s in d["stops"]] for d in after] == [
        [s["id"] for s in d["stops"]] for d in before
    ]


async def test_undo_of_rename_day_restores_the_old_title(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    untitled = (await a.post(f"/api/trips/{tid}/days", {})).json()
    ops = [
        {"op": "rename_day", "day_id": d2["id"], "title": "Beach"},
        {"op": "rename_day", "day_id": untitled["id"], "title": "Market"},
    ]
    applied = await confirm(a, db_session, sid, ops)
    assert [d["title"] for d in await days_of(a, tid)] == ["Arrive", "Beach", "Market"]
    await undo(a, applied)
    assert [d["title"] for d in await days_of(a, tid)] == ["Arrive", "Coast", None]


async def _items(db, tid) -> list[str]:  # type: ignore[no-untyped-def]
    db.expire_all()
    rows = await db.scalars(
        select(ChecklistItem)
        .where(ChecklistItem.trip_id == uuid.UUID(tid), ChecklistItem.deleted_at.is_(None))
        .order_by(ChecklistItem.position)
    )
    return [i.title for i in rows]


async def test_undo_of_add_checklist_items_deletes_the_created_items(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    db_session.add(ChecklistItem(trip_id=uuid.UUID(tid), title="Passport", position=0))
    await db_session.commit()
    items = [{"title": "Sunscreen"}, {"title": "Towel"}, {"title": "passport"}]
    applied = await confirm(a, db_session, sid, [{"op": "add_checklist_items", "items": items}])
    assert await _items(db_session, tid) == ["Passport", "Sunscreen", "Towel"]
    await undo(a, applied)
    assert await _items(db_session, tid) == ["Passport"]


async def test_undo_of_add_expense_deletes_the_expense(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    expense = {
        "op": "add_expense",
        "category": "food",
        "amount_minor": 1000,
        "currency": "EUR",
        "spent_on": "2026-11-10",
    }
    applied = await confirm(a, db_session, sid, [expense])
    assert len((await a.get(f"/api/trips/{tid}/expenses")).json()) == 1
    await undo(a, applied)
    assert (await a.get(f"/api/trips/{tid}/expenses")).json() == []


async def _lodgings(a, tid):  # type: ignore[no-untyped-def]
    return (await a.get(f"/api/trips/{tid}/lodgings")).json()


async def _four_days(a, tid, d1, d2):  # type: ignore[no-untyped-def]
    d3 = (await a.post(f"/api/trips/{tid}/days", {})).json()
    d4 = (await a.post(f"/api/trips/{tid}/days", {})).json()
    return [d1, d2, d3, d4]


async def test_undo_of_a_created_lodging_removes_it_and_its_day_links(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    op = {"op": "set_lodging", "place_id": str(place.id), "day_ids": [d1["id"], d2["id"]]}
    applied = await confirm(a, db_session, sid, [op])
    assert len(await _lodgings(a, tid)) == 1
    assert {d["lodging_id"] for d in await days_of(a, tid)} != {None}
    await undo(a, applied)
    assert await _lodgings(a, tid) == []
    assert {d["lodging_id"] for d in await days_of(a, tid)} == {None}


async def test_undo_of_a_removed_lodging_recreates_it_on_the_same_days(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    made = await a.post(
        f"/api/trips/{tid}/lodgings",
        {"place_id": str(place.id), "day_ids": [d1["id"], d2["id"]], "notes": "Late check-in"},
    )
    assert made.status_code == 201, made.text
    applied = await confirm(
        a, db_session, sid, [{"op": "set_lodging", "lodging_id": made.json()["id"], "remove": True}]
    )
    assert await _lodgings(a, tid) == []
    await undo(a, applied)
    [lodging] = await _lodgings(a, tid)
    assert lodging["place_id"] == str(place.id) and lodging["notes"] == "Late check-in"
    assert lodging["day_ids"] == [d1["id"], d2["id"]]
    assert {d["lodging_id"] for d in await days_of(a, tid)} == {lodging["id"]}


async def test_undo_of_moving_a_lodging_to_other_days_restores_the_old_days(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    d1, d2, d3, d4 = await _four_days(a, tid, d1, d2)
    made = await a.post(
        f"/api/trips/{tid}/lodgings", {"place_id": str(place.id), "day_ids": [d1["id"], d2["id"]]}
    )
    assert made.status_code == 201, made.text
    lid = made.json()["id"]
    op = {
        "op": "set_lodging",
        "lodging_id": lid,
        "place_id": str(place.id),
        "day_ids": [d3["id"], d4["id"]],
    }
    applied = await confirm(a, db_session, sid, [op])
    [moved] = await _lodgings(a, tid)
    assert moved["day_ids"] == [d3["id"], d4["id"]]  # disjoint from the old days
    await undo(a, applied)
    [back] = await _lodgings(a, tid)
    assert back["day_ids"] == [d1["id"], d2["id"]] and back["place_id"] == str(place.id)
    links = [d["lodging_id"] for d in await days_of(a, tid)]
    assert links == [back["id"], back["id"], None, None]


async def _nights(a, tid) -> list[int]:  # type: ignore[no-untyped-def]
    return [s["nights"] for s in (await a.get(f"/api/trips/{tid}/stays")).json()]


async def _stay_chat(make_actor, db_session):  # type: ignore[no-untyped-def]
    from tests.assistant.test_stays import _stay

    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    stay = await _stay(a, tid, other, 2)
    return a, tid, sid, stay


async def test_undo_of_stay_growth_restores_the_nights_and_drops_the_added_days(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, sid, stay = await _stay_chat(make_actor, db_session)
    days_before = len(await days_of(a, tid))
    await a.patch(f"/api/trips/{tid}", {"start_date": "2027-05-01", "end_date": "2027-05-04"})
    trip = (await a.get(f"/api/trips/{tid}")).json()
    applied = await confirm(
        a, db_session, sid, [{"op": "set_stay_nights", "stay_id": stay["id"], "nights": 4}]
    )
    assert await _nights(a, tid) == [4] and len(await days_of(a, tid)) == days_before + 2
    grown = (await a.get(f"/api/trips/{tid}")).json()
    assert grown["end_date"] != trip["end_date"]
    await undo(a, applied)
    assert await _nights(a, tid) == [2] and len(await days_of(a, tid)) == days_before
    assert (await a.get(f"/api/trips/{tid}")).json()["end_date"] == trip["end_date"]


async def test_undo_of_two_stay_extensions_in_one_proposal(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from tests.assistant.test_stays import _stay

    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    first = await _stay(a, tid, other, 2)
    second = await _stay(a, tid, place, 1)
    days_before = [d["id"] for d in await days_of(a, tid)]
    ops = [
        {"op": "set_stay_nights", "stay_id": first["id"], "nights": 3},
        {"op": "set_stay_nights", "stay_id": second["id"], "nights": 3},
    ]
    applied = await confirm(a, db_session, sid, ops)
    assert await _nights(a, tid) == [3, 3]
    rows = [(c["table"], c["id"]) for c in applied["undo"]]
    assert len(rows) == len(set(rows)), rows  # each added day is deleted once
    await undo(a, applied)
    assert await _nights(a, tid) == [2, 1]
    assert [d["id"] for d in await days_of(a, tid)] == days_before


async def test_stay_shrink_is_not_undoable(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, stay = await _stay_chat(make_actor, db_session)
    op = {"op": "set_stay_nights", "stay_id": stay["id"], "nights": 1}
    shown = [{"code": "set_stay_nights_shrinks", "params": {"old": 2, "new": 1}}]
    mid = await store_proposal(db_session, sid, [op], shown)
    r = await a.post(confirm_url(mid))
    assert r.status_code == 200, r.text
    applied = r.json()["proposal_applied"]
    assert applied["undo"] is None and applied["op_indexes"] == [0]
    assert await _nights(a, tid) == [1]


async def test_stay_shrink_with_moved_stops_has_no_undo(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    from tests.assistant.test_stays import _stay

    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 2)
    days = await days_of(a, tid)
    await a.post(f"/api/trips/{tid}/days/{days[-1]['id']}/stops", {"place_id": str(place.id)})
    op = {"op": "set_stay_nights", "stay_id": stay["id"], "nights": 1}
    card, _ = await _propose_ops(a, llm, sid, [op])
    assert card is not None and [o["op"] for o in card["ops"]] == ["set_stay_nights", "move_stop"]
    r = await a.post(confirm_url(card["message_id"]))
    assert r.status_code == 200, r.text
    assert r.json()["proposal_applied"]["undo"] is None
    assert len((await days_of(a, tid))[2]["stops"]) == 1


async def test_add_stay_is_not_undoable(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await _skeleton_chat(make_actor, db_session, llm)
    card, _ = await _propose_ops(a, llm, sid, [add_stay_op(ids["Beijing"], 3)])
    assert card is not None
    r = await a.post(confirm_url(card["message_id"]))
    assert r.status_code == 200, r.text
    assert r.json()["proposal_applied"]["undo"] is None
    assert [s["nights"] for s in (await a.get(f"/api/trips/{tid}/stays")).json()] == [3]


async def test_add_transport_is_not_undoable(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, sid, ids = await transport_chat(make_actor, db_session, llm)
    beijing, pingyao = await _two_stays(a, tid, ids)
    card, _ = await propose_transport(a, llm, sid, [_train(beijing["id"], pingyao["id"])])
    assert card is not None
    r = await a.post(confirm_url(card["message_id"]))
    assert r.status_code == 200, r.text
    assert r.json()["proposal_applied"]["undo"] is None
    assert len((await a.get(f"/api/trips/{tid}/bookings")).json()) == 1


async def test_undo_reverts_a_mixed_proposal(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    before = await days_of(a, tid)
    ops = [
        {"op": "rename_day", "day_id": d2["id"], "title": "Beach"},
        {"op": "add_stop", "day_id": d2["id"], "place_id": str(place.id), "kind": "sight"},
        {"op": "move_stop", "stop_id": s1["id"], "day_id": d2["id"], "position": 0},
    ]
    applied = await confirm(a, db_session, sid, ops)
    assert applied["op_indexes"] == [0, 1, 2]
    assert [d["day_id"] for d in applied["days"]] == [d1["id"], d2["id"]]
    await undo(a, applied)
    after = await days_of(a, tid)
    assert shape(after) == shape(before)
    assert [s["id"] for s in after[0]["stops"]] == [s1["id"]]


async def test_applied_days_hold_the_post_apply_state(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    ops = [
        {"op": "add_stop", "day_id": d1["id"], "place_id": str(place.id), "position": 0},
        {"op": "rename_day", "day_id": d2["id"], "title": "Beach"},
    ]
    applied = await confirm(a, db_session, sid, ops)
    days = await days_of(a, tid)
    assert applied["days"] == [
        {
            "day_id": d["id"],
            "version": d["version"],
            "lodging_id": d["lodging_id"],
            "lodging_version": None,
            "stops": [{"id": s["id"], "version": s["version"]} for s in d["stops"]],
        }
        for d in days
    ]


async def test_applied_days_carry_the_lodging_version_after_the_confirm(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from rumbo.trips.models import Lodging

    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    d1, d2, d3, d4 = await _four_days(a, tid, d1, d2)
    made = await a.post(
        f"/api/trips/{tid}/lodgings", {"place_id": str(place.id), "day_ids": [d1["id"], d2["id"]]}
    )
    lid = made.json()["id"]
    # the confirm itself changes the lodging (moves it), so the version is the one after it
    op = {
        "op": "set_lodging",
        "lodging_id": lid,
        "place_id": str(place.id),
        "day_ids": [d3["id"], d4["id"]],
    }
    applied = await confirm(a, db_session, sid, [op])
    row = (
        await db_session.execute(
            select(Lodging)
            .where(Lodging.id == uuid.UUID(lid))
            .execution_options(populate_existing=True)
        )
    ).scalar_one()
    assert applied["days"], applied
    linked = [d for d in applied["days"] if d["lodging_id"] is not None]
    assert {d["day_id"] for d in linked} == {d3["id"], d4["id"]}
    assert {d["lodging_id"] for d in linked} == {lid}
    assert {d["lodging_version"] for d in linked} == {row.version}
    assert all(d["lodging_version"] is None for d in applied["days"] if d["lodging_id"] is None)


async def test_applied_days_without_a_lodging_carry_no_lodging_version(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    op = {"op": "add_stop", "day_id": d1["id"], "place_id": str(place.id), "position": 0}
    applied = await confirm(a, db_session, sid, [op])
    assert [d["lodging_version"] for d in applied["days"]] == [None]


async def test_undo_after_another_member_changed_the_row_is_a_conflict(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    ed = await make_actor("ed@example.com")
    await a.invite(tid, "ed@example.com", "editor")
    applied = await confirm(
        a, db_session, sid, [{"op": "rename_day", "day_id": d2["id"], "title": "Beach"}]
    )
    assert (
        await ed.patch(f"/api/trips/{tid}/days/{d2['id']}", {"title": "Mine"})
    ).status_code == 200
    r = await a.post("/api/sync", {"changes": applied["undo"]})
    assert r.status_code == 409, r.text  # a conflict anywhere in the push
    [result] = r.json()["results"]
    assert result["status"] == "conflict" and result["row"]["title"] == "Mine"
    assert (await days_of(a, tid))[1]["title"] == "Mine"  # not overwritten


async def test_undo_of_a_delete_after_the_stop_changed_is_a_conflict(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    ed = await make_actor("ed@example.com")
    await a.invite(tid, "ed@example.com", "editor")
    op = {"op": "add_stop", "day_id": d2["id"], "place_id": str(place.id)}
    applied = await confirm(a, db_session, sid, [op])
    created = (await days_of(a, tid))[1]["stops"][0]
    assert (
        await ed.patch(f"/api/trips/{tid}/stops/{created['id']}", {"notes": "x"})
    ).status_code == 200
    r = await a.post("/api/sync", {"changes": applied["undo"]})
    assert r.status_code == 409, r.text
    [result] = r.json()["results"]
    assert result["status"] == "conflict"
    assert len((await days_of(a, tid))[1]["stops"]) == 1  # still there


async def _set_overnight(a, tid, day, stop) -> None:  # type: ignore[no-untyped-def]
    r = await a.patch(f"/api/trips/{tid}/days/{day['id']}", {"overnight_stop_id": stop["id"]})
    assert r.status_code == 200, r.text


async def test_undo_of_removing_the_overnight_stop_restores_the_days_overnight(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    await _set_overnight(a, tid, d1, s1)
    assert (await days_of(a, tid))[0]["overnight_stop_id"] == s1["id"]
    applied = await confirm(a, db_session, sid, [{"op": "remove_stop", "stop_id": s1["id"]}])
    day = (await days_of(a, tid))[0]
    assert day["overnight_stop_id"] is None
    plan = applied["undo"]
    created = [c for c in plan if c["table"] == "stops"]
    day_changes = [c for c in plan if c["table"] == "days"]
    assert len(created) == 1 and len(day_changes) == 1
    assert plan.index(day_changes[0]) > plan.index(created[0])  # after the stop create
    assert day_changes[0]["base_version"] == day["version"]
    assert day_changes[0]["data"] == {"overnight_stop_id": created[0]["id"]}
    assert [d["day_id"] for d in applied["days"]] == [d1["id"]]  # the day counts as touched
    await undo(a, applied)
    after = (await days_of(a, tid))[0]
    assert after["overnight_stop_id"] == after["stops"][0]["id"]
    assert after["overnight_stop_id"] != s1["id"]


async def test_undo_of_removing_a_non_overnight_stop_keeps_the_days_overnight(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    second = (
        await a.post(f"/api/trips/{tid}/days/{d1['id']}/stops", {"place_id": str(place.id)})
    ).json()
    await _set_overnight(a, tid, d1, second)
    applied = await confirm(a, db_session, sid, [{"op": "remove_stop", "stop_id": s1["id"]}])
    assert [c["table"] for c in applied["undo"]] == ["stops"]
    await undo(a, applied)
    after = (await days_of(a, tid))[0]
    assert after["overnight_stop_id"] == second["id"]


async def test_overnight_restore_after_a_rename_of_the_same_day_applies(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    await _set_overnight(a, tid, d1, s1)
    ops = [
        {"op": "remove_stop", "stop_id": s1["id"]},
        {"op": "rename_day", "day_id": d1["id"], "title": "Moved on"},
    ]
    applied = await confirm(a, db_session, sid, ops)
    await undo(a, applied)
    after = (await days_of(a, tid))[0]
    assert after["title"] == "Arrive"
    assert after["overnight_stop_id"] == after["stops"][0]["id"]


async def test_removing_a_booked_stop_is_not_undoable(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    booking = Booking(
        trip_id=uuid.UUID(tid), type="activity", provider="Tour", stop_id=uuid.UUID(s1["id"])
    )
    db_session.add(booking)
    await db_session.commit()
    applied = await confirm(a, db_session, sid, [{"op": "remove_stop", "stop_id": s1["id"]}])
    assert applied["undo"] is None
    assert (await days_of(a, tid))[0]["stops"] == []  # the confirm itself still ran
    assert [d["day_id"] for d in applied["days"]] == [d1["id"]]


async def test_undo_of_remove_stop_keeps_the_open_confirmation(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    url = f"/api/trips/{tid}/stops/{s1['id']}"
    r = await a.patch(url, {"hours_confirmed_for": "2026-11-09"})
    assert r.status_code == 200, r.text
    applied = await confirm(a, db_session, sid, [{"op": "remove_stop", "stop_id": s1["id"]}])
    await undo(a, applied)
    (recreated,) = (await days_of(a, tid))[0]["stops"]
    assert recreated["hours_confirmed_for"] == "2026-11-09"
