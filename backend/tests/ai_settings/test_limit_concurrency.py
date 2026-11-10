"""Concurrent metered runs must not overshoot the daily limit (committed sessions, real race)."""

import asyncio
import uuid
from collections.abc import AsyncIterator
from typing import Any

import anyio
import pytest
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.ai_settings.errors import AiDailyLimitReached
from rumbo.ai_settings.metered import metered_client
from rumbo.ai_settings.models import AiUsage
from rumbo.auth.models import User
from rumbo.config import Settings
from rumbo.integrations.llm.base import LlmClient
from rumbo.integrations.llm.types import LlmRequest, LlmResponse, TextPart, Usage


class SlowClient(LlmClient):
    provider = "anthropic"

    async def complete(self, request: LlmRequest) -> LlmResponse:
        await anyio.sleep(0.2)  # the run is long: usage is only known afterwards
        return LlmResponse(
            content=[TextPart(text="ok")],
            stop_reason="end_turn",
            usage=Usage(input_tokens=5),
            model="m",
        )

    def stream(self, request):  # type: ignore[no-untyped-def]
        raise NotImplementedError

    async def check_connection(self) -> None:
        return None

    async def aclose(self) -> None:
        return None


class Access:
    provider, model = "anthropic", "m"

    def __init__(self, user_id: uuid.UUID, client: LlmClient) -> None:
        self.user_id, self._client = user_id, client

    def client(self) -> LlmClient:
        return self._client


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


async def test_parallel_runs_do_not_overshoot_the_limit(
    committed_user: Any, settings: Settings
) -> None:
    maker, user_id = committed_user
    limited = Settings(**{**settings.model_dump(), "ai_daily_limit_chat": 2})
    req = LlmRequest(system="s", messages=[])

    async def run() -> str:
        async with maker() as s:
            try:
                async with metered_client(s, Access(user_id, SlowClient()), "chat", limited) as c:  # type: ignore[arg-type]
                    await c.complete(req)
            except AiDailyLimitReached:
                return "limited"
            return "ok"

    results = await asyncio.gather(*[run() for _ in range(6)])
    assert results.count("ok") == 2
    assert results.count("limited") == 4
    async with maker() as s:
        used = await s.scalar(
            select(func.count()).select_from(AiUsage).where(AiUsage.user_id == user_id)
        )
        tokens = await s.scalar(
            select(func.sum(AiUsage.input_tokens)).where(AiUsage.user_id == user_id)
        )
    assert used == 2 and tokens == 10


async def test_run_without_calls_gives_its_reservation_back(
    committed_user: Any, settings: Settings
) -> None:
    maker, user_id = committed_user
    async with maker() as s:
        async with metered_client(s, Access(user_id, SlowClient()), "chat", settings):  # type: ignore[arg-type]
            pass
    async with maker() as s:
        used = await s.scalar(
            select(func.count()).select_from(AiUsage).where(AiUsage.user_id == user_id)
        )
    assert used == 0
