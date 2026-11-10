"""Concurrent first saves: real committed sessions, so the two writers really race."""

import asyncio
import uuid
from collections.abc import AsyncIterator
from typing import Any

import pytest
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.ai_settings import service
from rumbo.ai_settings.models import UserAiProviderConfig, UserAiSettings
from rumbo.ai_settings.schemas import ProviderConfigIn
from rumbo.auth.models import User
from tests.ai_settings.conftest import KEY


@pytest.fixture
async def committed_user(
    database_url: str,
) -> AsyncIterator[tuple[async_sessionmaker[AsyncSession], uuid.UUID]]:
    """A committed user with no AI settings yet; removed again afterwards."""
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


async def test_concurrent_first_saves_of_the_same_provider_both_succeed(
    committed_user: Any, fake_factory: Any
) -> None:
    maker, user_id = committed_user
    body = ProviderConfigIn(api_key=KEY, model="claude-opus-5-5")

    async def save() -> Any:
        async with maker() as s:
            return await service.save_config(s, user_id, "anthropic", body)

    first, second = await asyncio.gather(save(), save())
    assert first.status == "valid"
    assert second.status == "valid"
    async with maker() as s:
        rows = (
            await s.scalars(
                select(UserAiProviderConfig).where(UserAiProviderConfig.user_id == user_id)
            )
        ).all()
        assert [r.provider for r in rows] == ["anthropic"]
        state = await s.get(UserAiSettings, user_id)
        assert state is not None and state.active_provider == "anthropic"


async def test_concurrent_first_saves_of_different_providers_both_succeed(
    committed_user: Any, fake_factory: Any
) -> None:
    maker, user_id = committed_user
    anthropic = ProviderConfigIn(api_key=KEY, model="claude-opus-5-5")
    gemini = ProviderConfigIn(api_key="AIza-test-key-1234", model="gemini-2.5-flash")

    async def save(provider: str, body: ProviderConfigIn) -> Any:
        async with maker() as s:
            return await service.save_config(s, user_id, provider, body)

    first, second = await asyncio.gather(save("anthropic", anthropic), save("gemini", gemini))
    assert first.status == "valid"
    assert second.status == "valid"
    async with maker() as s:
        providers = sorted(
            (
                await s.scalars(
                    select(UserAiProviderConfig.provider).where(
                        UserAiProviderConfig.user_id == user_id
                    )
                )
            ).all()
        )
        assert providers == ["anthropic", "gemini"]
        state = await s.get(UserAiSettings, user_id)
        # the first saved provider becomes active; the other save must not replace it
        assert state is not None and state.active_provider in ("anthropic", "gemini")
