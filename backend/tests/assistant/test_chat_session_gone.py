"""A streaming turn whose chat session is deleted mid-stream (trip deleted or chat removed)
ends with a clean `error` event and no exception leaving the stream."""

import json
import uuid

from sqlalchemy import select

from rumbo.assistant import service
from rumbo.assistant.models import ChatSession
from tests.helpers.assistant import send_message, setup_chat
from tests.helpers.llm import reply


def _events(response) -> list[tuple[str, dict]]:  # type: ignore[no-untyped-def]
    out = []
    for block in response.text.strip().split("\n\n"):
        if not block:
            continue
        name, data = block.split("\n", 1)
        out.append((name.removeprefix("event: "), json.loads(data.removeprefix("data: "))))
    return out


async def test_turn_whose_trip_is_deleted_mid_stream_ends_with_session_gone(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)
    original = llm._stream

    async def delete_trip_chats_then_answer(request):  # type: ignore[no-untyped-def]
        # The trip is deleted while the model is still answering: its chats go with it.
        await service.delete_trip_chats(db_session, uuid.UUID(tid))
        await db_session.commit()
        async for event in original(request):
            yield event

    llm._stream = delete_trip_chats_then_answer  # type: ignore[method-assign]
    llm.script = [reply("Here is your plan.")]

    r = await send_message(a, sid, "plan it")

    assert r.status_code == 200  # no exception escaped the stream
    events = _events(r)
    assert events[-1][0] == "error"
    assert events[-1][1]["code"] == "CHAT_SESSION_GONE"
    assert "done" not in [name for name, _ in events]
    gone = await db_session.scalars(select(ChatSession).where(ChatSession.id == uuid.UUID(sid)))
    assert gone.first() is None


async def test_unexpected_failure_with_session_kept_stays_internal_error(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, d1, d2, s1, sid, place, other = await setup_chat(make_actor, db_session)

    async def crash(request):  # type: ignore[no-untyped-def]
        raise RuntimeError("boom")
        yield  # pragma: no cover - makes this an async generator

    llm._stream = crash  # type: ignore[method-assign]

    r = await send_message(a, sid, "plan it")

    assert r.status_code == 200
    events = _events(r)
    assert events[-1] == ("error", {"code": "internal_error", "message": "Something went wrong."})
