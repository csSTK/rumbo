"""Replies without a tool call that end on a refusal or at max_tokens are not stored as complete."""

import json
import uuid

from sqlalchemy import select

from rumbo.ai_settings.models import AiUsage
from rumbo.assistant.models import ChatMessage
from rumbo.assistant.prompts import FAILED_NOTICE
from rumbo.integrations.llm.types import Usage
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
    llm.script = [reply(stop="refusal", usage=Usage(input_tokens=321, output_tokens=7))]
    events = _events(await send_message(a, sid))
    assert events[-1][0] == "error" and events[-1][1]["code"] == "AI_REFUSED"
    assert "done" not in [n for n, _ in events]
    # the refused call was billed: its tokens are on the usage row even though no reply was stored
    rows = (await db_session.scalars(select(AiUsage))).all()
    assert len(rows) == 1
    assert (rows[0].feature, rows[0].input_tokens, rows[0].output_tokens) == ("chat", 321, 7)


async def test_max_tokens_without_text_ends_with_ai_output_truncated(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply(stop="max_tokens", usage=Usage(input_tokens=654, output_tokens=4096))]
    events = _events(await send_message(a, sid))
    assert events[-1][0] == "error" and events[-1][1]["code"] == "AI_OUTPUT_TRUNCATED"
    # the truncated call was billed: its tokens are on the usage row even though no reply was stored
    rows = (await db_session.scalars(select(AiUsage))).all()
    assert len(rows) == 1
    assert (rows[0].feature, rows[0].input_tokens, rows[0].output_tokens) == ("chat", 654, 4096)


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


async def test_limit_reached_reply_drops_whitespace_only_text_parts(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    from rumbo.assistant import chat
    from rumbo.assistant.prompts import LIMIT_NOTICE
    from tests.helpers.llm import tool

    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.repeat = reply("  \n ", "looking", tool("get_trip", "u"))
    events = _events(await send_message(a, sid))
    assert len(llm.requests) == chat.MAX_ITERATIONS and events[-1][1]["limit_reached"] is True
    rows = list(
        await db_session.scalars(
            select(ChatMessage)
            .where(ChatMessage.session_id == uuid.UUID(sid))
            .order_by(ChatMessage.position)
        )
    )
    assert rows[-1].content == [
        {"type": "text", "text": "looking"},
        {"type": "text", "text": LIMIT_NOTICE},
    ]


async def test_final_reply_with_only_an_opaque_block_gets_the_failed_notice(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    from rumbo.assistant.chat import _is_visible
    from rumbo.integrations.llm.types import OpaquePart

    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    opaque = OpaquePart(provider="anthropic", data={"type": "thinking", "thinking": "hm"})
    llm.script = [reply(opaque)]
    assert _events(await send_message(a, sid))[-1][0] == "done"
    rows = list(
        await db_session.scalars(
            select(ChatMessage)
            .where(ChatMessage.session_id == uuid.UUID(sid))
            .order_by(ChatMessage.position)
        )
    )
    assert rows[-1].content[-1] == {"type": "text", "text": FAILED_NOTICE}
    assert rows[-1].content[0]["type"] == "opaque"
    assert _is_visible(rows[-1])
