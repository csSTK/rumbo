"""One in-flight chat turn per session: a second send gets 409 until the first stream ends."""

import asyncio
from typing import Any
from uuid import UUID

from sqlalchemy import func, select

from rumbo.ai_settings.models import AiUsage
from rumbo.assistant.models import ChatSession
from rumbo.config import get_settings
from rumbo.integrations.llm.types import LlmConnectionError
from tests.assistant.conftest import reply
from tests.helpers.assistant import send_message, setup_chat

# Bound for the stream-entered handshake. It only stops a hang; setup on a loaded host with a
# slow external PostGIS took 10-140 s once, so 5 s flaked.
ENTERED_TIMEOUT_S = 30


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
    await asyncio.wait_for(entered.wait(), ENTERED_TIMEOUT_S)
    second = await asyncio.wait_for(send_message(a, sid, "two"), 5)  # unguarded it would block
    assert second.status_code == 409
    assert len(llm.requests) == 0  # the rejected turn never reached the model
    release.set()
    assert (await first).status_code == 200
    assert len(llm.requests) == 1
    # The slot is free again once the stream has ended.
    assert (await send_message(a, sid, "three")).status_code == 200


async def test_lease_is_per_session_released_idempotently_and_expires(db_session) -> None:  # type: ignore[no-untyped-def]
    from datetime import timedelta

    import pytest
    from fastapi import HTTPException
    from sqlalchemy import update

    from rumbo.assistant import service
    from rumbo.assistant.models import ChatSession
    from rumbo.auth.models import User
    from tests.helpers.db import _trip

    user = User(email="lease@example.com")
    db_session.add(user)
    trip = await _trip(db_session)
    await db_session.flush()
    one, two = (ChatSession(user_id=user.id, trip_id=trip.id) for _ in range(2))
    db_session.add_all([one, two])
    await db_session.flush()

    token_one = await service.begin_turn(db_session, one.id)
    await service.begin_turn(db_session, two.id)  # another session is not blocked
    with pytest.raises(HTTPException) as exc:
        await service.begin_turn(db_session, one.id)
    assert exc.value.status_code == 409
    await service.end_turn(db_session, one.id, token_one)
    await service.end_turn(db_session, one.id, token_one)
    # A stale release (turn A ending after turn B began) must not free B's lease.
    token_b = await service.begin_turn(db_session, one.id)
    await service.end_turn(db_session, one.id, token_one)
    with pytest.raises(HTTPException):
        await service.begin_turn(db_session, one.id)
    await service.end_turn(db_session, one.id, token_b)
    await service.begin_turn(db_session, one.id)
    # A lease older than the timeout is a crashed turn and can be taken over.
    await db_session.execute(
        update(ChatSession)
        .where(ChatSession.id == one.id)
        .values(turn_started_at=func.now() - service.TURN_LEASE - timedelta(seconds=1))
    )
    await service.begin_turn(db_session, one.id)
    with pytest.raises(HTTPException):
        await service.begin_turn(db_session, one.id)


async def test_lease_rejects_a_second_turn_from_another_engine(database_url: str) -> None:
    """Two engines stand in for two API processes: the claim lives in the database."""
    import asyncio as aio
    import uuid

    import pytest
    from alembic import command
    from alembic.config import Config
    from fastapi import HTTPException
    from sqlalchemy.engine import make_url
    from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
    from sqlalchemy.pool import NullPool

    from rumbo.assistant import service
    from rumbo.assistant.models import ChatSession
    from rumbo.auth.models import User
    from tests.helpers.db import _trip
    from tests.helpers.migrations import BACKEND_DIR, _run

    name = f"lease_{uuid.uuid4().hex[:8]}"
    await _run(database_url, f'CREATE DATABASE "{name}"')
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    await aio.to_thread(command.upgrade, config, "head")

    engines = [create_async_engine(url, poolclass=NullPool) for _ in range(2)]
    try:
        async with AsyncSession(engines[0], expire_on_commit=False) as setup:
            user = User(email="x@example.com")
            setup.add(user)
            trip = await _trip(setup)
            await setup.flush()
            chat = ChatSession(user_id=user.id, trip_id=trip.id)
            setup.add(chat)
            await setup.commit()
        async with (
            AsyncSession(engines[0], expire_on_commit=False) as first,
            AsyncSession(engines[1], expire_on_commit=False) as second,
        ):
            token = await service.begin_turn(first, chat.id)
            with pytest.raises(HTTPException) as exc:
                await service.begin_turn(second, chat.id)
            assert exc.value.status_code == 409
            await service.end_turn(first, chat.id, token)
            token2 = await service.begin_turn(second, chat.id)  # free for the other process
            await service.end_turn(first, chat.id, token)  # stale token: no effect
            with pytest.raises(HTTPException):
                await service.begin_turn(first, chat.id)
            await service.end_turn(second, chat.id, token2)

        # Racing claims: exactly one wins.
        async def claim() -> bool:
            async with AsyncSession(engines[1], expire_on_commit=False) as s:
                try:
                    await service.begin_turn(s, chat.id)
                except HTTPException:
                    return False
                return True

        wins = await aio.gather(claim(), claim(), claim(), claim())
        assert sum(wins) == 1
    finally:
        for engine in engines:
            await engine.dispose()
        await _run(database_url, f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')


async def test_early_exits_release_the_slot_and_the_reservation(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm, settings
) -> None:
    from sqlalchemy import func, select

    a, _tid, d1, d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("ok")]
    bad = await send_message(a, sid, view={"day_id": "00000000-0000-0000-0000-000000000000"})
    assert bad.status_code == 422
    assert await db_session.scalar(select(func.count()).select_from(AiUsage)) == 0
    limited = settings.model_copy(update={"ai_daily_limit_chat": 0})
    overrides = a.app.dependency_overrides
    original = overrides[get_settings]
    overrides[get_settings] = lambda: limited
    assert (await send_message(a, sid)).status_code == 429
    overrides[get_settings] = original  # not pop: the real settings would read the local .env
    assert (await send_message(a, sid)).status_code == 200  # not stuck on 409


async def test_a_failed_stream_releases_the_slot(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [LlmConnectionError("down"), reply("fine")]
    assert (await send_message(a, sid)).status_code == 200  # error event inside a 200 stream
    assert (await send_message(a, sid)).status_code == 200


async def test_a_cancelled_stream_releases_the_lease(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    a, _tid, _d1, _d2, _s1, sid, _p, _o = await setup_chat(make_actor, db_session)
    llm.script = [reply("never"), reply("after")]
    entered, release = _gate(llm)
    first = asyncio.create_task(send_message(a, sid, "one"))
    await asyncio.wait_for(entered.wait(), ENTERED_TIMEOUT_S)
    first.cancel()  # client disconnect
    await asyncio.gather(first, return_exceptions=True)
    # The gate is still closed, so a lease that is still held cannot be a turn that finished.
    lease: object = "unset"
    loop = asyncio.get_running_loop()
    deadline = loop.time() + 5
    while loop.time() < deadline:
        db_session.expire_all()
        lease = await db_session.scalar(
            select(ChatSession.turn_token).where(ChatSession.id == UUID(sid))
        )
        if lease is None:
            break
        await asyncio.sleep(0.02)
    assert lease is None, "the cancelled turn kept its lease"
    release.set()
    assert (await send_message(a, sid, "two")).status_code == 200


async def test_session_list_reports_turn_running_while_the_lease_is_held(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_rest, sid, _p, _o = await setup_chat(make_actor, db_session)

    async def running() -> bool:
        listed = (await a.get(f"/api/trips/{tid}/chat-sessions")).json()
        return next(s for s in listed if s["id"] == sid)["turn_running"]

    assert await running() is False
    llm.script = [reply("first")]
    entered, release = _gate(llm)
    first = asyncio.create_task(send_message(a, sid, "one"))
    await asyncio.wait_for(entered.wait(), ENTERED_TIMEOUT_S)
    assert await running() is True
    release.set()
    await first
    assert await running() is False


async def test_expired_lease_is_not_reported_as_running(make_actor, db_session, llm) -> None:  # type: ignore[no-untyped-def]
    from datetime import timedelta
    from uuid import UUID

    from sqlalchemy import update

    from rumbo.assistant import service
    from rumbo.assistant.models import ChatSession

    a, tid, *_rest, sid, _p, _o = await setup_chat(make_actor, db_session)
    await service.begin_turn(db_session, UUID(sid))
    await db_session.execute(
        update(ChatSession)
        .where(ChatSession.id == UUID(sid))
        .values(turn_started_at=func.now() - service.TURN_LEASE - timedelta(seconds=1))
    )
    await db_session.commit()
    listed = (await a.get(f"/api/trips/{tid}/chat-sessions")).json()
    assert listed[0]["turn_running"] is False


async def test_turn_running_is_not_visible_to_another_trip_member(  # type: ignore[no-untyped-def]
    make_actor, db_session, llm
) -> None:
    a, tid, *_rest, sid, _p, _o = await setup_chat(make_actor, db_session)
    ed = await make_actor("ed@example.com")
    assert (await a.invite(tid, "ed@example.com", "editor")).status_code in (200, 201)
    llm.script = [reply("first")]
    entered, release = _gate(llm)
    first = asyncio.create_task(send_message(a, sid, "one"))
    await asyncio.wait_for(entered.wait(), ENTERED_TIMEOUT_S)
    # The member sees only their own sessions, never the owner's running turn.
    assert (await ed.get(f"/api/trips/{tid}/chat-sessions")).json() == []
    assert (await ed.get(f"/api/chat-sessions/{sid}/messages")).status_code == 404
    release.set()
    await first
