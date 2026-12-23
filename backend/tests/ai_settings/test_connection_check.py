"""The connection check of a saved provider: overall time limit, no database transaction."""

from __future__ import annotations

import asyncio

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import service
from rumbo.ai_settings.errors import AiError
from rumbo.ai_settings.schemas import ProviderConfigIn
from rumbo.auth.models import User
from tests.ai_settings.conftest import KEY, FakeClient, FakeFactory


async def _user(db: AsyncSession) -> User:
    user = User(email="check@example.com")
    db.add(user)
    await db.commit()
    return user


@pytest.mark.parametrize("provider", ["anthropic", "openai_compatible", "gemini"])
async def test_a_check_that_hangs_ends_as_unreachable(
    db_session: AsyncSession,
    fake_factory: FakeFactory,
    monkeypatch: pytest.MonkeyPatch,
    provider: str,
) -> None:
    async def hang(_self: FakeClient) -> None:
        await asyncio.sleep(30)

    monkeypatch.setattr(FakeClient, "check_connection", hang)
    monkeypatch.setattr(service, "CHECK_CONNECTION_TIMEOUT_SECONDS", 0.05)
    user = await _user(db_session)
    body = ProviderConfigIn(api_key=KEY, model="m", base_url="https://93.184.216.34/v1")
    with pytest.raises(AiError) as caught:
        async with asyncio.timeout(4):
            await service.save_config(db_session, user.id, provider, body)
    assert caught.value.status_code == 502
    assert caught.value.code == "AI_PROVIDER_UNREACHABLE"
    assert fake_factory.clients[0].closed


async def test_no_transaction_is_open_while_the_provider_is_checked(
    db_session: AsyncSession, fake_factory: FakeFactory, monkeypatch: pytest.MonkeyPatch
) -> None:
    open_during_check: list[bool] = []

    async def look(_self: FakeClient) -> None:
        open_during_check.append(db_session.in_transaction())

    monkeypatch.setattr(FakeClient, "check_connection", look)
    user = await _user(db_session)
    await service.get_config(db_session, user.id, "anthropic")  # as the request does: a read
    assert db_session.in_transaction()
    await service.save_config(db_session, user.id, "anthropic", ProviderConfigIn(api_key=KEY))
    assert open_during_check == [False]
