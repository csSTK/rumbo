"""Tool-call ids of a replayed chat are unique, provider-valid and paired with their result."""

from __future__ import annotations

import uuid
from typing import Any

import pytest
from sqlalchemy import select

from rumbo.assistant import chat, service
from rumbo.assistant.chat import to_messages
from rumbo.assistant.models import ChatMessage, ChatSession
from rumbo.integrations.llm.anthropic import _message as anthropic_message
from rumbo.integrations.llm.gemini import _params as gemini_params
from rumbo.integrations.llm.openai_compatible import _messages as openai_messages
from rumbo.integrations.llm.types import (
    LlmRequest,
    Message,
    ToolResultPart,
    ToolUsePart,
)
from tests.helpers.assistant import send_message, setup_chat
from tests.helpers.llm import reply, tool


def _msg(position: int, role: str, content: list[dict[str, Any]]) -> ChatMessage:
    return ChatMessage(position=position, role=role, content=content)


def _use(call_id: str, name: str) -> dict[str, Any]:
    return {"type": "tool_use", "id": call_id, "name": name, "input": {}}


def _result(call_id: str, content: str) -> dict[str, Any]:
    return {"type": "tool_result", "tool_use_id": call_id, "content": content, "is_error": False}


def _legacy_history() -> list[ChatMessage]:
    """What an old Gemini chat stored: every model step restarted at call_0."""
    return [
        _msg(0, "user", [{"type": "text", "text": "plan"}]),
        _msg(1, "assistant", [_use("call_0", "get_trip")]),
        _msg(2, "tool", [_result("call_0", "TRIP")]),
        _msg(3, "assistant", [_use("call_0", "get_day")]),
        _msg(4, "tool", [_result("call_0", "DAY")]),
        _msg(5, "assistant", [{"type": "text", "text": "done"}]),
        _msg(6, "user", [{"type": "text", "text": "and?"}]),
    ]


def _calls(messages: list[Message]) -> list[ToolUsePart]:
    return [
        p
        for m in messages
        if not isinstance(m.content, str)
        for p in m.content
        if isinstance(p, ToolUsePart)
    ]


def _results(messages: list[Message]) -> list[ToolResultPart]:
    return [
        p
        for m in messages
        if not isinstance(m.content, str)
        for p in m.content
        if isinstance(p, ToolResultPart)
    ]


def test_replay_gives_duplicate_ids_unique_paired_ids() -> None:
    messages = to_messages(_legacy_history())
    calls, results = _calls(messages), _results(messages)
    assert len({c.id for c in calls}) == 2
    assert [(c.id, c.name) for c in calls] == [
        (r.tool_use_id, n) for r, n in zip(results, ["get_trip", "get_day"], strict=True)
    ]
    assert [r.content for r in results] == ["TRIP", "DAY"]


def test_replay_replaces_empty_and_invalid_ids_on_call_and_result() -> None:
    stored = [
        _msg(0, "user", [{"type": "text", "text": "go"}]),
        _msg(1, "assistant", [_use("", "a"), _use("bad id!", "b")]),
        _msg(2, "tool", [_result("", "A"), _result("bad id!", "B")]),
    ]
    messages = to_messages(stored)
    calls, results = _calls(messages), _results(messages)
    assert all(c.id and c.id.replace("_", "").isalnum() for c in calls)
    assert [c.id for c in calls] == [r.tool_use_id for r in results]
    assert len({c.id for c in calls}) == 2


def test_replay_keeps_valid_unique_ids() -> None:
    stored = [
        _msg(0, "user", [{"type": "text", "text": "go"}]),
        _msg(1, "assistant", [_use("toolu_01abc", "a")]),
        _msg(2, "tool", [_result("toolu_01abc", "A")]),
    ]
    messages = to_messages(stored)
    assert _calls(messages)[0].id == "toolu_01abc"
    assert _results(messages)[0].tool_use_id == "toolu_01abc"


def test_replayed_legacy_history_has_unique_paired_ids_for_anthropic_and_openai() -> None:
    messages = to_messages(_legacy_history())
    anthropic_ids = [
        b["id"]
        for m in messages
        for b in anthropic_message(m)["content"]
        if isinstance(b, dict) and b.get("type") == "tool_use"
    ]
    anthropic_result_ids = [
        b["tool_use_id"]
        for m in messages
        for b in anthropic_message(m)["content"]
        if isinstance(b, dict) and b.get("type") == "tool_result"
    ]
    assert len(set(anthropic_ids)) == 2
    assert anthropic_ids == anthropic_result_ids

    wire = [w for m in messages for w in openai_messages(m)]
    call_ids = [tc["id"] for w in wire for tc in w.get("tool_calls", [])]
    result_ids = [w["tool_call_id"] for w in wire if w["role"] == "tool"]
    assert len(set(call_ids)) == 2
    assert call_ids == result_ids


def test_gemini_results_take_the_name_of_the_call_before_them_even_with_repeated_ids() -> None:
    """The adapter pairs by order too, for histories that were not normalised."""
    history = [
        Message(role="user", content="go"),
        Message(role="assistant", content=[ToolUsePart(id="call_0", name="get_trip", input={})]),
        Message(role="user", content=[ToolResultPart(tool_use_id="call_0", content="T")]),
        Message(role="assistant", content=[ToolUsePart(id="call_0", name="get_day", input={})]),
        Message(role="user", content=[ToolResultPart(tool_use_id="call_0", content="D")]),
    ]
    contents, _ = gemini_params(LlmRequest(system="s", messages=history, max_tokens=16))
    names = [
        p.function_response.name
        for c in contents
        for p in (c.parts or [])
        if p.function_response is not None
    ]
    assert names == ["get_trip", "get_day"]


async def _stored_tool_ids(db_session, sid):  # type: ignore[no-untyped-def]
    rows = (
        await db_session.scalars(
            select(ChatMessage).where(ChatMessage.session_id == sid).order_by(ChatMessage.position)
        )
    ).all()
    uses = [b["id"] for m in rows for b in m.content if b["type"] == "tool_use"]
    results = [b["tool_use_id"] for m in rows for b in m.content if b["type"] == "tool_result"]
    return uses, results


async def test_live_turn_replaces_an_id_reused_from_an_earlier_turn(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply(tool("get_trip", "call_0")), reply("one")]
    await send_message(a, sid, "first")
    llm.script = [reply(tool("get_trip", "call_0")), reply("two")]
    await send_message(a, sid, "second")

    uses, results = await _stored_tool_ids(db_session, sid)
    assert len(uses) == 2 and len(set(uses)) == 2
    assert uses == results
    # the next replay keeps the stored ids as they are
    assert [c.id for c in _calls(llm.requests[-1].messages)] == [uses[0], uses[1]]


async def test_live_turn_replaces_an_id_with_a_trailing_newline(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply(tool("get_trip", "abc\n")), reply("done")]
    await send_message(a, sid, "go")

    uses, results = await _stored_tool_ids(db_session, sid)
    assert len(uses) == 1 and uses == results
    assert uses[0] != "abc\n" and "\n" not in uses[0]


def test_replay_replaces_an_id_with_a_trailing_newline() -> None:
    stored = [
        _msg(0, "user", [{"type": "text", "text": "go"}]),
        _msg(1, "assistant", [_use("abc\n", "a")]),
        _msg(2, "tool", [_result("abc\n", "A")]),
    ]
    messages = to_messages(stored)
    assert _calls(messages)[0].id != "abc\n"
    assert _calls(messages)[0].id == _results(messages)[0].tool_use_id


def test_replay_of_the_same_history_gives_identical_ids() -> None:
    first = _calls(to_messages(_legacy_history()))
    second = _calls(to_messages(_legacy_history()))
    assert [c.id for c in first] == [c.id for c in second]
    assert len({c.id for c in first}) == 2


def test_replay_replacement_never_collides_with_a_valid_id_elsewhere_in_the_history() -> None:
    probe = _calls(to_messages(_legacy_history()))[1].id  # the id a repeated call_0 gets
    stored = [
        _msg(0, "user", [{"type": "text", "text": "go"}]),
        _msg(1, "assistant", [_use("call_0", "a")]),
        _msg(2, "tool", [_result("call_0", "A")]),
        _msg(3, "assistant", [_use("call_0", "b"), _use(probe, "c")]),
        _msg(4, "tool", [_result("call_0", "B"), _result(probe, "C")]),
    ]
    calls = _calls(to_messages(stored))
    assert len({c.id for c in calls}) == 3
    assert calls[2].id == probe


@pytest.mark.parametrize("left_out", ["orphaned_exchange", "outside_the_window"])
async def test_live_turn_replaces_an_id_of_a_stored_row_that_is_not_replayed(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, monkeypatch, left_out
) -> None:
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    session = await db_session.get(ChatSession, uuid.UUID(sid))
    rows = [
        ("user", [{"type": "text", "text": "first"}]),
        ("assistant", [_use("call_0", "get_trip")]),
        ("tool", [_result("call_0", "TRIP")]),
    ]
    if left_out == "outside_the_window":
        monkeypatch.setattr(chat, "MAX_HISTORY_MESSAGES", 2)
        rows += [
            ("assistant", [{"type": "text", "text": "done"}]),
            ("user", [{"type": "text", "text": "more"}]),
            ("assistant", [{"type": "text", "text": "sure"}]),
        ]
    for role, content in rows:
        await service.append_message(db_session, session, role, content)
    await db_session.commit()
    llm.script = [reply(tool("get_trip", "call_0")), reply("two")]
    # "first" again reuses the cut-off question, so its tool exchange is not replayed
    await send_message(a, sid, "first" if left_out == "orphaned_exchange" else "second")

    assert not _calls(llm.requests[0].messages)  # the row with the id is not replayed
    uses, results = await _stored_tool_ids(db_session, sid)
    assert len(uses) == 2 and len(set(uses)) == 2
    assert uses == results
