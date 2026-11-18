"""reserve_usage releases its advisory lock when the daily limit is reached (committed sessions)."""

import uuid
from collections.abc import AsyncIterator
from typing import Any

import pytest
from sqlalchemy import delete, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.ai_settings import service
from rumbo.ai_settings.errors import AiDailyLimitReached
from rumbo.auth.models import User
from rumbo.config import Settings
from rumbo.integrations.llm.types import Usage


@pytest.fixture
async def committed_user(
    database_url: str,
) -> AsyncIterator[tuple[async_sessionmaker[AsyncSession], uuid.UUID]]:
    engine = create_async_engine(database_url, poolclass=NullPool)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    user_id = uuid.uuid4()
    async with maker() as s:
        s.add(User(id=user_id, email=f"{user_id}@example.com"))
        await s.commit()
    try:
        yield maker, user_id
    finally:
        async with maker() as s:
            await s.execute(delete(User).where(User.id == user_id))
            await s.commit()
        await engine.dispose()


async def test_limit_reached_rolls_back_and_releases_the_advisory_lock(
    committed_user: Any, settings: Settings
) -> None:
    maker, user_id = committed_user
    limited = Settings(**{**settings.model_dump(), "ai_daily_limit_chat": 1})
    async with maker() as s:
        await service.record_usage(s, user_id, "chat", "anthropic", "m", Usage())

    key = f"ai_usage:{user_id}:chat"
    async with maker() as s:
        with pytest.raises(AiDailyLimitReached):
            await service.reserve_usage(s, user_id, "chat", "anthropic", "m", limited)
        # the transaction (and with it the advisory lock) ended before the error propagated
        assert not s.in_transaction()
        async with maker() as other:
            got = await other.scalar(
                text("SELECT pg_try_advisory_xact_lock(hashtextextended(:k, 0))"), {"k": key}
            )
            await other.rollback()
    assert got is True
