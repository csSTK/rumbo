"""Confirm a subset of a proposal's ops (`op_indexes`) and the stored `proposal_applied`."""

import uuid

import pytest
from sqlalchemy import select

from rumbo.assistant import service
from rumbo.assistant.models import ChatMessage, ChatSession
from rumbo.auth.models import User
from rumbo.budget.models import Expense
from rumbo.trips.models import TripMember
from tests.assistant.test_stays import _propose_ops, _stay
from tests.helpers.assistant import setup_chat


async def store_proposal(db, sid, ops, display=None) -> str:  # type: ignore[no-untyped-def]
    """A pending proposal message of the session, as the assistant would have stored it."""
    session = await db.get(ChatSession, uuid.UUID(sid))
    proposal = {"summary": "Do it", "ops": ops, "display": display or []}
    message = await service.append_message(
        db, session, "assistant", [{"type": "text", "text": "Please confirm."}], proposal
    )
    await db.commit()
    return str(message.id)


def confirm_url(mid: str) -> str:
    return f"/api/chat-messages/{mid}/confirm"


async def days_of(a, tid):  # type: ignore[no-untyped-def]
    return (await a.get(f"/api/trips/{tid}/days")).json()


def three_ops(d2, place, s1) -> list[dict]:  # type: ignore[type-arg]
    return [
        {"op": "rename_day", "day_id": d2["id"], "title": "Beach"},
        {"op": "add_stop", "day_id": d2["id"], "place_id": str(place.id)},
        {"op": "remove_stop", "stop_id": s1["id"]},
    ]


async def test_subset_applies_only_the_ticked_ops(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    mid = await store_proposal(db_session, sid, three_ops(d2, place, s1))
    r = await a.post(confirm_url(mid), {"op_indexes": [2, 0]})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["applied"] == 2 and body["message"]["proposal_status"] == "confirmed"
    assert body["proposal_applied"]["op_indexes"] == [0, 2]
    days = await days_of(a, tid)
    assert days[1]["title"] == "Beach"  # op 0
    assert days[1]["stops"] == []  # op 1 (add_stop) was not ticked
    assert days[0]["stops"] == []  # op 2 removed the stop


async def test_confirm_without_body_applies_all_and_stores_all_indexes(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    mid = await store_proposal(db_session, sid, three_ops(d2, place, s1))
    r = await a.post(confirm_url(mid))
    assert r.status_code == 200, r.text
    assert r.json()["applied"] == 3 and r.json()["proposal_applied"]["op_indexes"] == [0, 1, 2]
    assert len((await days_of(a, tid))[1]["stops"]) == 1


@pytest.mark.parametrize(
    "indexes", [[], [0, 0], [3], [-1], [0, 7], "all", [1.5], list(range(201))], ids=str
)
async def test_rejects_invalid_op_indexes(make_actor, db_session, indexes) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    mid = await store_proposal(db_session, sid, three_ops(d2, place, s1))
    r = await a.post(confirm_url(mid), {"op_indexes": indexes})
    assert r.status_code == 422, r.text
    msg = await db_session.get(ChatMessage, uuid.UUID(mid))
    await db_session.refresh(msg)
    assert msg is not None and msg.proposal_status == "pending" and msg.proposal_applied is None
    assert (await days_of(a, tid))[1]["title"] == "Coast"


async def test_stale_op_in_the_subset_rejects_the_whole_subset(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    mid = await store_proposal(db_session, sid, three_ops(d2, place, s1))
    assert (await a.delete(f"/api/trips/{tid}/stops/{s1['id']}")).status_code == 204
    r = await a.post(confirm_url(mid), {"op_indexes": [0, 2]})
    assert r.status_code == 409, r.text
    assert (await days_of(a, tid))[1]["title"] == "Coast"  # the rename was not applied either
    msg = await db_session.get(ChatMessage, uuid.UUID(mid))
    await db_session.refresh(msg)
    assert msg is not None and msg.proposal_status == "rejected" and msg.proposal_applied is None


async def test_stale_op_outside_the_subset_does_not_block(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    mid = await store_proposal(db_session, sid, three_ops(d2, place, s1))
    # the place stays in the trip through another stop; only the removed stop goes stale
    keep = await a.post(f"/api/trips/{tid}/days/{d2['id']}/stops", {"place_id": str(place.id)})
    assert keep.status_code == 201, keep.text
    assert (await a.delete(f"/api/trips/{tid}/stops/{s1['id']}")).status_code == 204
    r = await a.post(confirm_url(mid), {"op_indexes": [0, 1]})
    assert r.status_code == 200, r.text
    days = await days_of(a, tid)
    assert days[1]["title"] == "Beach" and len(days[1]["stops"]) == 2


async def test_viewer_cannot_confirm_a_subset(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    mid = await store_proposal(db_session, sid, three_ops(d2, place, s1))
    uid = (
        await db_session.execute(select(User.id).where(User.email == "a@example.com"))
    ).scalar_one()
    member = await db_session.get(TripMember, (uuid.UUID(tid), uid))
    assert member is not None
    member.role = "viewer"
    await db_session.commit()
    assert (await a.post(confirm_url(mid), {"op_indexes": [0]})).status_code == 403
    msg = await db_session.get(ChatMessage, uuid.UUID(mid))
    await db_session.refresh(msg)
    assert msg is not None and msg.proposal_status == "pending"
    assert (await days_of(a, tid))[1]["title"] == "Coast"


_EXPENSE = {
    "op": "add_expense",
    "category": "food",
    "amount_minor": 1000,
    "currency": "EUR",
    "spent_on": "2026-11-10",
}


async def _expenses(db, tid) -> list[Expense]:  # type: ignore[no-untyped-def]
    db.expire_all()
    rows = await db.scalars(
        select(Expense).where(Expense.trip_id == uuid.UUID(tid), Expense.deleted_at.is_(None))
    )
    return list(rows)


async def test_add_expense_must_be_alone_within_the_subset(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    ops = [_EXPENSE, {"op": "rename_day", "day_id": d2["id"], "title": "Beach"}]
    both = await store_proposal(db_session, sid, ops)
    assert (await a.post(confirm_url(both), {"op_indexes": [0, 1]})).status_code == 409
    assert await _expenses(db_session, tid) == []
    again = await store_proposal(db_session, sid, ops)
    r = await a.post(confirm_url(again), {"op_indexes": [0]})
    assert r.status_code == 200, r.text
    assert len(await _expenses(db_session, tid)) == 1
    assert (await days_of(a, tid))[1]["title"] == "Coast"


async def test_proposal_applied_is_stored_and_listed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    mid = await store_proposal(db_session, sid, three_ops(d2, place, s1))
    r = await a.post(confirm_url(mid), {"op_indexes": [0]})
    applied = r.json()["proposal_applied"]
    assert r.json()["message"]["proposal_applied"] == applied
    listed = (await a.get(f"/api/chat-sessions/{sid}/messages")).json()
    stored = next(m for m in listed if m["id"] == mid)
    assert stored["proposal_applied"] == applied
    assert [d["day_id"] for d in applied["days"]] == [d2["id"]]
    day = (await days_of(a, tid))[1]
    assert applied["days"][0]["version"] == day["version"]
    assert applied["days"][0]["stops"] == [] and applied["days"][0]["lodging_id"] is None
    rejected = await store_proposal(db_session, sid, three_ops(d2, place, s1))
    await a.post(f"/api/chat-messages/{rejected}/reject")
    listed = (await a.get(f"/api/chat-sessions/{sid}/messages")).json()
    assert next(m for m in listed if m["id"] == rejected)["proposal_applied"] is None


async def test_proposal_applied_cannot_change_after_the_confirm(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    mid = await store_proposal(db_session, sid, three_ops(d2, place, s1))
    assert (await a.post(confirm_url(mid), {"op_indexes": [0]})).status_code == 200
    msg = await db_session.get(ChatMessage, uuid.UUID(mid))
    assert msg is not None
    await db_session.refresh(msg)
    msg.proposal_applied = {"op_indexes": [0, 1], "undo": None, "days": []}
    with pytest.raises(service.AppendOnlyViolation):
        await db_session.flush()
    db_session.expire(msg)


async def test_proposal_applied_can_be_set_together_with_pending_to_confirmed(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    mid = await store_proposal(db_session, sid, three_ops(d2, place, s1))
    msg = await db_session.get(ChatMessage, uuid.UUID(mid))
    assert msg is not None
    msg.proposal_status = "confirmed"
    msg.proposal_applied = {"op_indexes": [0], "undo": None, "days": []}
    await db_session.flush()
    # but not on its own, while the proposal is still pending
    other_mid = await store_proposal(db_session, sid, three_ops(d2, place, s1))
    pending = await db_session.get(ChatMessage, uuid.UUID(other_mid))
    assert pending is not None
    pending.proposal_applied = {"op_indexes": [0], "undo": None, "days": []}
    with pytest.raises(service.AppendOnlyViolation):
        await db_session.flush()
    db_session.expire(pending)


def test_op_indexes_longer_than_200_are_refused_at_parse_time() -> None:
    from pydantic import ValidationError

    from rumbo.assistant.schemas import ConfirmIn

    assert ConfirmIn(op_indexes=list(range(200))).op_indexes is not None
    with pytest.raises(ValidationError, match="too_long"):
        ConfirmIn(op_indexes=list(range(201)))


async def _assert_untouched(a, tid, db_session, mid: str, status: str) -> None:  # type: ignore[no-untyped-def]
    assert (await days_of(a, tid))[1]["title"] == "Coast"  # the valid op was not applied
    msg = await db_session.get(ChatMessage, uuid.UUID(mid))
    await db_session.refresh(msg)
    assert msg is not None and msg.proposal_status == status and msg.proposal_applied is None


@pytest.mark.parametrize("body", [None, {"op_indexes": [0, 1]}, {"op_indexes": [1]}], ids=str)
async def test_non_dict_stored_op_is_409_and_applies_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session, body
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    ops = [{"op": "rename_day", "day_id": d2["id"], "title": "Beach"}, "not an op"]
    mid = await store_proposal(db_session, sid, ops)
    r = await (a.post(confirm_url(mid), body) if body else a.post(confirm_url(mid)))
    assert r.status_code == 409, r.text
    await _assert_untouched(a, tid, db_session, mid, "rejected")


async def test_valid_op_next_to_a_non_dict_op_still_applies_alone(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    ops = [{"op": "rename_day", "day_id": d2["id"], "title": "Beach"}, "not an op"]
    mid = await store_proposal(db_session, sid, ops)
    r = await a.post(confirm_url(mid), {"op_indexes": [0]})
    assert r.status_code == 200, r.text
    assert r.json()["proposal_applied"]["op_indexes"] == [0]
    assert (await days_of(a, tid))[1]["title"] == "Beach"


async def test_load_ops_raises_stale_for_an_out_of_range_index(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    from rumbo.assistant import apply
    from rumbo.trips.access import get_trip_access

    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    mid = await store_proposal(
        db_session, sid, [{"op": "rename_day", "day_id": d2["id"], "title": "Beach"}]
    )
    message = await db_session.get(ChatMessage, uuid.UUID(mid))
    session = await db_session.get(ChatSession, uuid.UUID(sid))
    user = await db_session.scalar(select(User).where(User.email == "a@example.com"))
    assert message and session and user
    access = await get_trip_access(db_session, user, uuid.UUID(tid), "editor")
    for indexes in ([1], [0, 5], [-1]):
        with pytest.raises(apply.StaleProposal):
            await apply.load_ops(db_session, session, access, user, message, indexes)
    ops = await apply.load_ops(db_session, session, access, user, message, [0])
    assert len(ops) == 1


async def _shrink_card(make_actor, db_session, llm):  # type: ignore[no-untyped-def]
    """A card shrinking a 3-night stay by 2: op 0 the shrink, ops 1 and 2 the server's moves."""
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    stay = await _stay(a, tid, other, 3)  # days 3-5
    days = await days_of(a, tid)
    stops = []
    for day in days[3:]:
        r = await a.post(f"/api/trips/{tid}/days/{day['id']}/stops", {"place_id": str(place.id)})
        assert r.status_code == 201, r.text
        stops.append(r.json())
    op = {"op": "set_stay_nights", "stay_id": stay["id"], "nights": 1}
    card, result = await _propose_ops(a, llm, sid, [op])
    assert card is not None and len(card["ops"]) == 3, result
    return a, tid, card["message_id"], stay, days, stops, place


async def _stop_ids(a, tid) -> list[list[str]]:  # type: ignore[no-untyped-def]
    return [[s["id"] for s in d["stops"]] for d in await days_of(a, tid)]


@pytest.mark.parametrize("indexes", [[1], [1, 2]], ids=str)
async def test_moves_without_their_shrink_are_422(make_actor, db_session, llm, indexes) -> None:  # type: ignore[no-untyped-def]
    a, tid, mid, stay, days, stops, place = await _shrink_card(make_actor, db_session, llm)
    before = await _stop_ids(a, tid)
    r = await a.post(confirm_url(mid), {"op_indexes": indexes})
    assert r.status_code == 422, r.text
    assert await _stop_ids(a, tid) == before
    msg = await db_session.get(ChatMessage, uuid.UUID(mid))
    await db_session.refresh(msg)
    assert msg is not None and msg.proposal_status == "pending"


async def test_shrink_without_some_moves_removes_the_unticked_stop(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, mid, stay, days, stops, place = await _shrink_card(make_actor, db_session, llm)
    r = await a.post(confirm_url(mid), {"op_indexes": [0, 1]})
    assert r.status_code == 200, r.text
    ids = await _stop_ids(a, tid)
    assert len(ids) == 3 and ids[2] == [stops[0]["id"]]
    assert all(stops[1]["id"] not in day for day in ids)


async def test_unlisted_stop_on_a_removed_day_makes_the_shrink_stale(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, mid, stay, days, stops, place = await _shrink_card(make_actor, db_session, llm)
    r = await a.post(f"/api/trips/{tid}/days/{days[4]['id']}/stops", {"place_id": str(place.id)})
    assert r.status_code == 201, r.text
    before = await _stop_ids(a, tid)
    r = await a.post(confirm_url(mid))
    assert r.status_code == 409, r.text
    assert await _stop_ids(a, tid) == before
    assert [s["nights"] for s in (await a.get(f"/api/trips/{tid}/stays")).json()] == [3]


async def test_move_of_a_stop_that_left_the_removed_days_is_stale(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, mid, stay, days, stops, place = await _shrink_card(make_actor, db_session, llm)
    r = await a.patch(f"/api/trips/{tid}/stops/{stops[0]['id']}", {"day_id": days[0]["id"]})
    assert r.status_code == 200, r.text
    before = await _stop_ids(a, tid)
    assert (await a.post(confirm_url(mid))).status_code == 409
    assert await _stop_ids(a, tid) == before


async def test_stored_shrink_without_listed_moves_still_applies(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session, ai=False)
    stay = await _stay(a, tid, other, 3)
    days = await days_of(a, tid)
    r = await a.post(f"/api/trips/{tid}/days/{days[4]['id']}/stops", {"place_id": str(place.id)})
    assert r.status_code == 201, r.text
    op = {"op": "set_stay_nights", "stay_id": stay["id"], "nights": 1}
    shown = [{"code": "set_stay_nights_shrinks", "params": {"old": 3, "new": 1}}]
    mid = await store_proposal(db_session, sid, [op], shown)
    r = await a.post(confirm_url(mid))
    assert r.status_code == 200, r.text
    assert len(await days_of(a, tid)) == 3


# Skeleton proposals: a subset of stays and transport on an unchanged trip


async def _skeleton(make_actor, db_session, llm):  # type: ignore[no-untyped-def]
    from tests.assistant.test_transport_tools import _chat, _propose, _stay, _train

    a, tid, sid, ids = await _chat(make_actor, db_session, llm)
    ops = [
        _stay(ids["Beijing"], 3),
        _stay(ids["Pingyao"], 2),
        _stay(ids["Beijing"], 4),
        _train("op:1", "op:2"),
    ]
    card, _ = await _propose(a, llm, sid, ops)
    assert card is not None
    assert card["ops"][3]["params"]["stay_ops"] == [1, 2]  # the card unticks the train with them
    return a, tid, card["message_id"], ids


async def _stay_nights(a, tid):  # type: ignore[no-untyped-def]
    return [(s["place_id"], s["nights"]) for s in (await a.get(f"/api/trips/{tid}/stays")).json()]


@pytest.mark.parametrize("subset", [[1, 2, 3], [0, 2], [1, 2], [2]])
async def test_skeleton_subset_applies_exactly_the_ticked_ops(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, subset
) -> None:
    a, tid, mid, ids = await _skeleton(make_actor, db_session, llm)
    r = await a.post(confirm_url(mid), {"op_indexes": subset})
    assert r.status_code == 200, r.text
    nights = [3, 2, 4]
    assert [n for _, n in await _stay_nights(a, tid)] == [nights[i] for i in subset if i < 3]
    bookings = (await a.get(f"/api/trips/{tid}/bookings")).json()
    assert len(bookings) == (1 if 3 in subset else 0)
    if bookings:  # op:1 and op:2 were remapped to the ticked stays
        stays = (await a.get(f"/api/trips/{tid}/stays")).json()
        assert bookings[0]["start_place_id"] == stays[0]["place_id"] == ids["Pingyao"]
        assert bookings[0]["end_place_id"] == stays[1]["place_id"] == ids["Beijing"]


async def test_skeleton_transport_with_an_unticked_stay_is_refused_and_stays_pending(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, mid, _ = await _skeleton(make_actor, db_session, llm)
    r = await a.post(confirm_url(mid), {"op_indexes": [0, 2, 3]})  # train needs stay 1
    assert r.status_code == 422, r.text
    assert await _stay_nights(a, tid) == []
    message = await db_session.get(ChatMessage, uuid.UUID(mid))
    await db_session.refresh(message)
    assert message.proposal_status == "pending"
    again = await a.post(confirm_url(mid), {"op_indexes": [1, 2, 3]})
    assert again.status_code == 200, again.text


async def test_skeleton_subset_after_a_real_trip_change_is_still_stale(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, mid, ids = await _skeleton(make_actor, db_session, llm)
    r = await a.post(f"/api/trips/{tid}/stays", {"place_id": ids["Beijing"], "nights": 6})
    assert r.status_code == 201, r.text
    r = await a.post(confirm_url(mid), {"op_indexes": [1, 2]})
    assert r.status_code == 409, r.text
    message = await db_session.get(ChatMessage, uuid.UUID(mid))
    await db_session.refresh(message)
    assert message.proposal_status == "rejected"


async def test_skeleton_transport_alone_is_refused_and_stays_pending(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, mid, _ = await _skeleton(make_actor, db_session, llm)
    r = await a.post(confirm_url(mid), {"op_indexes": [3]})
    assert r.status_code == 422, r.text
    message = await db_session.get(ChatMessage, uuid.UUID(mid))
    await db_session.refresh(message)
    assert message.proposal_status == "pending"
