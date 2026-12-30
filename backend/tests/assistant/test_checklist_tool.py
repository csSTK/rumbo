import json
import uuid

from sqlalchemy import select

from rumbo.assistant.models import ChatMessage
from rumbo.auth.models import User
from rumbo.checklist.models import ChecklistItem
from rumbo.trips.models import TripMember
from tests.helpers.assistant import send_message, setup_chat
from tests.helpers.llm import reply, tool


def _events(response) -> list[tuple[str, dict]]:  # type: ignore[no-untyped-def]
    out = []
    for block in response.text.strip().split("\n\n"):
        if block:
            name, data = block.split("\n", 1)
            out.append((name.removeprefix("event: "), json.loads(data.removeprefix("data: "))))
    return out


async def _items(db, tid):  # type: ignore[no-untyped-def]
    db.expire_all()
    rows = await db.scalars(
        select(ChecklistItem)
        .where(ChecklistItem.trip_id == uuid.UUID(tid), ChecklistItem.deleted_at.is_(None))
        .order_by(ChecklistItem.position)
    )
    return [
        {
            "title": i.title,
            "category": i.category,
            "quantity": i.quantity,
            "checked_at": i.checked_at,
            "assignee_user_id": i.assignee_user_id,
        }
        for i in rows
    ]


async def _add(db, tid, title, position):  # type: ignore[no-untyped-def]
    db.add(ChecklistItem(trip_id=uuid.UUID(tid), title=title, position=position))
    await db.commit()


async def _propose(a, llm, sid, items):  # type: ignore[no-untyped-def]
    llm.script = [
        reply(tool("propose_checklist_items", "c1", summary="Beach gear", items=items)),
        reply("Please confirm."),
    ]
    events = _events(await send_message(a, sid, "what to pack"))
    return next((d for n, d in events if n == "proposal"), None)


async def test_proposal_saves_nothing_until_confirm_then_appends_unchecked(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    await _add(db_session, tid, "Passport", 0)
    card = await _propose(
        a,
        llm,
        sid,
        [
            {"title": "Sunscreen", "category": "Health", "quantity": 2},
            {"title": "passport"},
            {"title": "Towel"},
            {"title": "towel"},
        ],
    )
    assert card is not None and card["ops"][0]["op"] == "add_checklist_items"
    msg = await db_session.get(ChatMessage, uuid.UUID(card["message_id"]))
    assert msg is not None and msg.proposal is not None
    assert [i["title"] for i in msg.proposal["ops"][0]["items"]] == ["Sunscreen", "Towel"]
    assert [i["title"] for i in await _items(db_session, tid)] == ["Passport"]
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    items = await _items(db_session, tid)
    assert [i["title"] for i in items] == ["Passport", "Sunscreen", "Towel"]
    assert items[1]["quantity"] == 2 and items[1]["category"] == "health"
    assert all(i["checked_at"] is None and i["assignee_user_id"] is None for i in items[1:])


async def test_confirm_skips_titles_added_since_the_proposal(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    card = await _propose(a, llm, sid, [{"title": "Sunscreen"}, {"title": "Towel"}])
    assert card is not None
    await _add(db_session, tid, "SUNSCREEN", 0)
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    assert [i["title"] for i in await _items(db_session, tid)] == ["SUNSCREEN", "Towel"]


def _tool_result(llm) -> str:  # type: ignore[no-untyped-def]
    """The tool result the model got back on its last request."""
    return json.dumps(llm.requests[-1].messages[-1].content[0].model_dump())


def _tool_data(llm) -> dict:  # type: ignore[no-untyped-def, type-arg]
    raw = llm.requests[-1].messages[-1].content[0].content
    return json.loads(raw.removeprefix("<tool_data>").removesuffix("</tool_data>"))


async def test_tool_result_lists_added_and_skipped_titles(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    await _add(db_session, tid, "Passport", 0)
    titles = ["Sunscreen", "passport", "Towel", "towel"]
    assert await _propose(a, llm, sid, [{"title": t} for t in titles]) is not None
    data = _tool_data(llm)
    assert data["added"] == ["Sunscreen", "Towel"]
    assert data["skipped"] == ["passport", "towel"]


async def test_identical_repeats_in_one_call_are_listed_as_skipped(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    assert await _propose(a, llm, sid, [{"title": "Towel"}, {"title": "Towel"}]) is not None
    data = _tool_data(llm)
    assert data["added"] == ["Towel"] and data["skipped"] == ["Towel"]


async def test_rejects_invalid_tool_input(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    bad = [
        ([], "items"),
        ([{"title": ""}], "title"),
        ([{"title": "x" * 201}], "title"),
        ([{"title": "a", "quantity": 0}], "quantity"),
        ([{"title": "a", "quantity": 1000}], "quantity"),
        ([{"title": "a", "category": "c" * 51}], "category"),
        ([{"title": f"item {i}"} for i in range(31)], "items"),
        (["not an object"], "items.0"),
    ]
    for items, field in bad:
        assert await _propose(a, llm, sid, items) is None
        result = _tool_result(llm)
        assert "Invalid arguments" in result and field in result, (items, result)
    assert await _items(db_session, tid) == []
    assert await _propose(a, llm, sid, [{"title": "Sunscreen", "quantity": 2}]) is not None
    assert "proposal_created" in _tool_result(llm)


async def test_all_duplicates_creates_no_proposal(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    await _add(db_session, tid, "Passport", 0)
    await _add(db_session, tid, "Towel", 1)
    assert await _propose(a, llm, sid, [{"title": "passport"}, {"title": "TOWEL"}]) is None
    assert "already on the packing list: passport, TOWEL" in _tool_result(llm)
    msgs = (
        await db_session.scalars(
            select(ChatMessage).where(ChatMessage.session_id == uuid.UUID(sid))
        )
    ).all()
    assert msgs and all(m.proposal is None for m in msgs)


async def test_viewer_cannot_confirm_and_nothing_is_added(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    card = await _propose(a, llm, sid, [{"title": "Sunscreen"}])
    assert card is not None
    uid = (
        await db_session.execute(select(User.id).where(User.email == "a@example.com"))
    ).scalar_one()
    member = await db_session.get(TripMember, (uuid.UUID(tid), uid))
    assert member is not None
    member.role = "viewer"
    await db_session.commit()
    assert (await a.post(f"/api/chat-messages/{card['message_id']}/confirm")).status_code == 403
    member.role = "owner"
    await db_session.commit()
    assert await _items(db_session, tid) == []


async def test_second_proposal_tool_in_one_turn_is_rejected(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    rename = {"op": "rename_day", "day_id": d1["id"], "title": "Beach"}
    llm.script = [
        reply(
            tool("propose_changes", "p1", summary="Rename", ops=[rename]),
            tool("propose_checklist_items", "p2", summary="Gear", items=[{"title": "Towel"}]),
        ),
        reply("Please confirm."),
    ]
    events = _events(await send_message(a, sid, "do both"))
    cards = [d for n, d in events if n == "proposal"]
    assert len(cards) == 1 and cards[0]["ops"][0]["op"] == "rename_day"
    result = json.dumps(llm.requests[-1].messages[-1].model_dump())
    assert "Only one proposal per message" in result
    assert "proposal_created" in result


def test_system_prompt_mentions_the_packing_list_tool() -> None:
    from rumbo.assistant.prompts import SYSTEM_PROMPT

    assert "propose_checklist_items" in SYSTEM_PROMPT


def test_system_prompt_says_to_name_only_the_added_items() -> None:
    from rumbo.assistant.prompts import SYSTEM_PROMPT

    assert "name only the items listed in added as proposed" in SYSTEM_PROMPT


async def _add_private(db, tid, owner_email, title, position):  # type: ignore[no-untyped-def]
    uid = (await db.execute(select(User.id).where(User.email == owner_email))).scalar_one()
    db.add(
        ChecklistItem(
            trip_id=uuid.UUID(tid),
            title=title,
            position=position,
            private_user_id=uid,
            assignee_user_id=uid,
        )
    )
    await db.commit()


async def _add_member(make_actor, db, tid, email):  # type: ignore[no-untyped-def]
    await make_actor(email)
    uid = (await db.execute(select(User.id).where(User.email == email))).scalar_one()
    db.add(TripMember(trip_id=uuid.UUID(tid), user_id=uid, role="editor"))
    await db.commit()


async def test_other_members_private_items_do_not_dedupe_proposals(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    await _add_member(make_actor, db_session, tid, "b@example.com")
    await _add_private(db_session, tid, "b@example.com", "Secret diary", 0)
    card = await _propose(a, llm, sid, [{"title": "secret diary"}, {"title": "Towel"}])
    assert card is not None
    msg = await db_session.get(ChatMessage, uuid.UUID(card["message_id"]))
    assert msg is not None and msg.proposal is not None
    assert len(msg.proposal["ops"][0]["items"]) == 2
    # the model never saw the other member's private title
    assert "Secret diary" not in json.dumps(
        [m.model_dump() for r in llm.requests for m in r.messages]
    )
    r = await a.post(f"/api/chat-messages/{card['message_id']}/confirm")
    assert r.status_code == 200, r.text
    db_session.expire_all()
    rows = (
        await db_session.scalars(select(ChecklistItem).where(ChecklistItem.title == "secret diary"))
    ).all()
    assert len(rows) == 1 and rows[0].private_user_id is None  # proposals add shared items


async def test_own_private_items_dedupe_proposals(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    await _add_private(db_session, tid, "a@example.com", "My meds", 0)
    assert await _propose(a, llm, sid, [{"title": "my meds"}]) is None
    assert "already on the packing list: my meds" in _tool_result(llm)
    assert await _propose(a, llm, sid, [{"title": "my meds"}, {"title": "Towel"}]) is not None
    data = _tool_data(llm)
    assert data["added"] == ["Towel"] and data["skipped"] == ["my meds"]


async def test_other_members_private_item_leaves_the_result_unchanged(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    await _add_member(make_actor, db_session, tid, "b@example.com")
    await _add(db_session, tid, "Passport", 0)
    items = [{"title": "Secret diary"}, {"title": "passport"}]

    card = await _propose(a, llm, sid, items)
    without = _tool_data(llm)
    await _add_private(db_session, tid, "b@example.com", "Secret diary", 1)
    card_with = await _propose(a, llm, sid, items)

    assert card is not None and card_with is not None
    assert _tool_data(llm) == without
    assert without["added"] == ["Secret diary"] and without["skipped"] == ["passport"]
    assert {**card_with, "message_id": None} == {**card, "message_id": None}


async def test_tool_result_has_the_season_of_the_trips_main_place(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    from datetime import date

    from rumbo.trips.models import Trip

    a, tid, *_, sid, _p, _o = await setup_chat(make_actor, db_session)
    trip = await db_session.get(Trip, uuid.UUID(tid))
    assert trip is not None
    trip.start_date, trip.end_date = date(2027, 12, 28), date(2028, 1, 2)
    await db_session.commit()
    assert await _propose(a, llm, sid, [{"title": "Scarf"}]) is not None
    raw = llm.requests[-1].messages[-1].content[0].content
    context = json.loads(raw.removeprefix("<tool_data>").removesuffix("</tool_data>"))[
        "trip_context"
    ]
    assert context["seasons"] == ["winter"] and context["months"] == ["December", "January"]
