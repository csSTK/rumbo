"""Replies without a tool call that end on a refusal or at max_tokens are not stored as complete."""

import json
import uuid

from sqlalchemy import select

from rumbo.assistant.models import ChatMessage
from rumbo.assistant.prompts import FAILED_NOTICE
from tests.helpers.assistant import send_message, setup_chat
from tests.helpers.llm import reply


def _events(response) -> list[tuple[str, dict]]:  # type: ignore[no-untyped-def]
    out = []
    for block in response.text.strip().split("\n\n"):
        name, data = block.split("\n", 1)
        out.append((name.removeprefix("event: "), json.loads(data.removeprefix("data: "))))
    return out


async def test_refusal_without_tool_calls_ends_with_ai_refused(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply(stop="refusal")]
    events = _events(await send_message(a, sid))
    assert events[-1][0] == "error" and events[-1][1]["code"] == "AI_REFUSED"
    assert "done" not in [n for n, _ in events]


async def test_max_tokens_without_text_ends_with_ai_output_truncated(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply(stop="max_tokens")]
    events = _events(await send_message(a, sid))
    assert events[-1][0] == "error" and events[-1][1]["code"] == "AI_OUTPUT_TRUNCATED"


async def test_max_tokens_with_text_keeps_the_text_and_marks_it_cut_off_in_storage(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("A long answer that stops mid", stop="max_tokens"), reply("Next")]
    events = _events(await send_message(a, sid))
    assert events[-1][0] == "done" and events[-1][1]["cut_off"] is True
    rows = list(
        await db_session.scalars(
            select(ChatMessage)
            .where(ChatMessage.session_id == uuid.UUID(sid))
            .order_by(ChatMessage.position)
        )
    )
    assert rows[-1].content[0] == {"type": "text", "text": "A long answer that stops mid"}
    assert rows[-1].content[-1] == {"type": "cut_off"}
    # the marker is not model content: the next turn replays only the text
    again = _events(await send_message(a, sid, "go on"))
    assert again[-1][1]["cut_off"] is False
    replayed = llm.requests[1].messages[1].content
    assert [p.type for p in replayed] == ["text"]  # type: ignore[union-attr]


async def test_complete_reply_is_not_marked_cut_off(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("Done.")]
    events = _events(await send_message(a, sid))
    assert events[-1][1]["cut_off"] is False


async def test_whitespace_only_reply_is_stored_as_the_failed_notice(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("  \n\t ")]
    events = _events(await send_message(a, sid))
    assert events[-1][0] == "done"
    rows = list(
        await db_session.scalars(
            select(ChatMessage)
            .where(ChatMessage.session_id == uuid.UUID(sid))
            .order_by(ChatMessage.position)
        )
    )
    assert rows[-1].content == [{"type": "text", "text": FAILED_NOTICE}]
