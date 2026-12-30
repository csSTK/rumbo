import asyncio
import json
import uuid

import pytest
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.assistant import service
from rumbo.assistant.models import ChatMessage, ChatSession
from rumbo.auth.models import User
from rumbo.trips.models import Trip

TEXT = [{"type": "text", "text": "hi"}]


async def _session(db: AsyncSession) -> ChatSession:
    user = User(email=f"{uuid.uuid4().hex[:6]}@example.com")
    db.add(user)
    await db.flush()
    trip = Trip(title="T", travel_style="road_trip")
    db.add(trip)
    await db.flush()
    s = ChatSession(user_id=user.id, trip_id=trip.id)
    db.add(s)
    await db.flush()
    return s


async def test_append_sets_position_and_bumps_last_message_at(db_session) -> None:  # type: ignore[no-untyped-def]
    s = await _session(db_session)
    before = s.last_message_at
    m1 = await service.append_message(db_session, s, "user", TEXT)
    m2 = await service.append_message(db_session, s, "assistant", TEXT)
    assert (m1.position, m2.position) == (1, 2)
    assert s.last_message_at >= before


async def test_rejects_bad_role_and_empty_or_malformed_content(db_session) -> None:  # type: ignore[no-untyped-def]
    s = await _session(db_session)
    with pytest.raises(service.InvalidMessage):
        await service.append_message(db_session, s, "system", TEXT)
    for content in ([], "text", [1], {"type": "text"}):
        with pytest.raises(service.InvalidMessage):
            await service.append_message(db_session, s, "user", content)  # type: ignore[arg-type]


async def test_rejects_unknown_block_types_and_keeps_the_ones_the_server_stores(
    db_session,  # type: ignore[no-untyped-def]
) -> None:
    s = await _session(db_session)
    for bad in (
        [{"type": "thinking", "thinking": "x"}],
        [{"type": "image"}],
        [{"type": "document"}],
        [{"text": "no type"}],
        [{"type": 5}],
        [*TEXT, {"type": "evil"}],
    ):
        with pytest.raises(service.InvalidMessage):
            await service.append_message(db_session, s, "assistant", bad)
    ok = [
        {"type": "text", "text": "hi"},
        {"type": "tool_use", "id": "t1", "name": "x", "input": {}},
        {"type": "tool_result", "tool_use_id": "t1", "content": "{}"},
        {"type": "opaque", "provider": "anthropic", "data": {"type": "thinking"}},
        {"type": "cut_off"},
    ]
    await service.append_message(db_session, s, "assistant", ok)


async def test_rejects_oversized_message(db_session) -> None:  # type: ignore[no-untyped-def]
    s = await _session(db_session)
    big = [{"type": "text", "text": "x" * (service.MAX_CONTENT_BYTES + 1)}]
    with pytest.raises(service.InvalidMessage):
        await service.append_message(db_session, s, "user", big)
    ok = [{"type": "text", "text": "x" * (service.MAX_CONTENT_BYTES - 100)}]
    assert len(json.dumps(ok)) < service.MAX_CONTENT_BYTES
    await service.append_message(db_session, s, "user", ok)
    with pytest.raises(service.InvalidMessage):
        await service.append_message(
            db_session, s, "assistant", TEXT, proposal={"x": "y" * service.MAX_CONTENT_BYTES}
        )


async def test_proposal_status_transitions_once(db_session) -> None:  # type: ignore[no-untyped-def]
    s = await _session(db_session)
    plain = await service.append_message(db_session, s, "assistant", TEXT)
    assert plain.proposal_status is None
    with pytest.raises(service.ProposalNotPending):
        await service.resolve_proposal(db_session, plain, "confirmed")
    m = await service.append_message(db_session, s, "assistant", TEXT, proposal={"a": 1})
    assert m.proposal_status == "pending"
    await service.resolve_proposal(db_session, m, "confirmed")
    assert m.proposal_status == "confirmed"
    with pytest.raises(service.ProposalNotPending):
        await service.resolve_proposal(db_session, m, "rejected")
    other = await service.append_message(db_session, s, "assistant", TEXT, proposal={"a": 1})
    with pytest.raises(service.InvalidMessage):
        await service.resolve_proposal(db_session, other, "pending")  # type: ignore[arg-type]


async def test_content_cannot_be_updated(db_session) -> None:  # type: ignore[no-untyped-def]
    s = await _session(db_session)
    m = await service.append_message(db_session, s, "user", TEXT)
    m.content = [{"type": "text", "text": "edited"}]
    with pytest.raises(service.AppendOnlyViolation):
        await db_session.flush()
    db_session.expunge_all()


async def test_db_rejects_bad_enum_values_and_proposal_mismatch(db_session) -> None:  # type: ignore[no-untyped-def]
    s = await _session(db_session)
    for kw in (
        {"role": "system", "content": TEXT},
        {"role": "user", "content": TEXT, "proposal_status": "pending"},
        {"role": "user", "content": TEXT, "proposal": {"a": 1}},
        {"role": "user", "content": TEXT, "proposal": {"a": 1}, "proposal_status": "done"},
    ):
        async with db_session.begin_nested():
            db_session.add(ChatMessage(session_id=s.id, position=99, **kw))
            with pytest.raises(IntegrityError):
                await db_session.flush()


def test_unique_constraint_name_matches_migration() -> None:
    names = {c.name for c in ChatMessage.__table__.constraints}
    assert "uq_chat_messages_session_id_position" in names


async def test_resolved_proposal_cannot_be_reassigned_directly(db_session) -> None:  # type: ignore[no-untyped-def]
    s = await _session(db_session)
    m = await service.append_message(db_session, s, "assistant", TEXT, proposal={"a": 1})
    await service.resolve_proposal(db_session, m, "confirmed")
    m.proposal_status = "rejected"
    with pytest.raises(service.AppendOnlyViolation):
        await db_session.flush()
    db_session.expunge_all()


@pytest.fixture
async def committed(database_url: str):  # type: ignore[no-untyped-def]
    """A committed user, trip and session (separate connections need real commits)."""
    engine = create_async_engine(database_url, poolclass=NullPool)
    factory = async_sessionmaker(engine, expire_on_commit=False)
    async with factory() as db:
        user = User(email=f"{uuid.uuid4().hex[:8]}@example.com")
        db.add(user)
        await db.flush()
        trip = Trip(title="T", travel_style="road_trip")
        db.add(trip)
        await db.flush()
        s = ChatSession(user_id=user.id, trip_id=trip.id)
        db.add(s)
        await db.commit()
        ids = (user.id, trip.id, s.id)
    yield factory, ids[2]
    async with factory() as db:
        await db.execute(delete(Trip).where(Trip.id == ids[1]))
        await db.execute(delete(User).where(User.id == ids[0]))
        await db.commit()
    await engine.dispose()


async def test_concurrent_appends_get_contiguous_positions(committed) -> None:  # type: ignore[no-untyped-def]
    factory, session_id = committed
    n = 8

    async def append(i: int) -> None:
        async with factory() as db:
            s = await db.get(ChatSession, session_id)
            assert s is not None
            await service.append_message(db, s, "user", [{"type": "text", "text": str(i)}])
            await db.commit()

    await asyncio.gather(*(append(i) for i in range(n)))
    async with factory() as db:
        positions = list(
            await db.scalars(
                select(ChatMessage.position)
                .where(ChatMessage.session_id == session_id)
                .order_by(ChatMessage.position)
            )
        )
    assert positions == list(range(1, n + 1))


async def test_concurrent_resolves_only_one_wins(committed) -> None:  # type: ignore[no-untyped-def]
    factory, session_id = committed
    async with factory() as db:
        s = await db.get(ChatSession, session_id)
        assert s is not None
        m = await service.append_message(db, s, "assistant", TEXT, proposal={"a": 1})
        await db.commit()
        message_id = m.id

    async def resolve(new_status: str) -> str:
        async with factory() as db:
            msg = await db.get(ChatMessage, message_id)
            assert msg is not None
            try:
                await service.resolve_proposal(db, msg, new_status)
                await db.commit()
            except service.ProposalNotPending:
                return "lost"
            return "won"

    results = await asyncio.gather(resolve("confirmed"), resolve("rejected"))
    assert sorted(results) == ["lost", "won"]
