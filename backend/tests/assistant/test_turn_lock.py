"""One in-flight chat turn per session: a second send gets 409 until the first stream ends."""

import asyncio
from typing import Any

from rumbo.ai_settings.models import AiUsage
from rumbo.config import Settings, get_settings
from rumbo.integrations.llm.types import LlmConnectionError
from tests.assistant.conftest import reply
from tests.helpers.assistant import send_message, setup_chat


def _gate(llm: Any) -> tuple[asyncio.Event, asyncio.Event]:
    """Make the scripted client's stream block until `release` is set."""
    entered, release = asyncio.Event(), asyncio.Event()
    original = llm._stream

    async def gated(request):  # type: ignore[no-untyped-def]
        entered.set()
        await release.wait()
        async for item in original(request):
            yield item

    llm._stream = gated
    return entered, release


async def test_second_in_flight_turn_in_the_same_session_gets_409(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("first"), reply("third")]
    entered, release = _gate(llm)
    first = asyncio.create_task(send_message(a, sid, "one"))
    await asyncio.wait_for(entered.wait(), 5)
    second = await asyncio.wait_for(send_message(a, sid, "two"), 5)  # unguarded it would block
    assert second.status_code == 409
    assert len(llm.requests) == 0  # the rejected turn never reached the model
    release.set()
    assert (await first).status_code == 200
    assert len(llm.requests) == 1
    # The slot is free again once the stream has ended.
    assert (await send_message(a, sid, "three")).status_code == 200


def test_slots_are_per_session_and_end_turn_is_idempotent() -> None:
    import uuid

    import pytest
    from fastapi import HTTPException

    from rumbo.assistant import service

    one, two = uuid.uuid4(), uuid.uuid4()
    service.begin_turn(one)
    service.begin_turn(two)  # another session is not blocked
    with pytest.raises(HTTPException) as exc:
        service.begin_turn(one)
    assert exc.value.status_code == 409
    service.end_turn(one)
    service.end_turn(one)
    service.begin_turn(one)
    service.end_turn(one)
    service.end_turn(two)


async def test_early_exits_release_the_slot_and_the_reservation(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, settings
) -> None:
    from sqlalchemy import func, select

    a, _tid, d1, d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("ok")]
    bad = await send_message(a, sid, view={"day_id": "00000000-0000-0000-0000-000000000000"})
    assert bad.status_code == 422
    assert await db_session.scalar(select(func.count()).select_from(AiUsage)) == 0
    limited = Settings(**{**settings.model_dump(), "ai_daily_limit_chat": 0})
    a.app.dependency_overrides[get_settings] = lambda: limited  # type: ignore[attr-defined]
    assert (await send_message(a, sid)).status_code == 429
    a.app.dependency_overrides.pop(get_settings)  # type: ignore[attr-defined]
    assert (await send_message(a, sid)).status_code == 200  # not stuck on 409


async def test_a_failed_stream_releases_the_slot(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [LlmConnectionError("down"), reply("fine")]
    assert (await send_message(a, sid)).status_code == 200  # error event inside a 200 stream
    assert (await send_message(a, sid)).status_code == 200
