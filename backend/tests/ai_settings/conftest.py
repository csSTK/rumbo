from __future__ import annotations

from typing import Any

import pytest

from rumbo.integrations.llm.base import LlmClient
from rumbo.integrations.llm.types import LlmError
from tests.trips.conftest import Actor, mailer, make_actor, settings

__all__ = ["make_actor", "mailer", "settings", "FakeFactory", "put"]

KEY = "sk-ant-api03-SECRETSECRETSECRETSECRETSECRETSECRET-a1b2"
PUBLIC_URL = "https://93.184.216.34/v1"  # public IP literal: no DNS in tests


class FakeClient(LlmClient):
    def __init__(self, provider: str, error: LlmError | None, kwargs: dict[str, Any]) -> None:
        self.provider = provider
        self.error = error
        self.kwargs = kwargs
        self.checked = False
        self.closed = False
        self.web_search_supported = False

    @property
    def supports_web_search(self) -> bool:
        return self.web_search_supported

    async def complete(self, request):  # type: ignore[no-untyped-def]
        raise NotImplementedError

    def stream(self, request):  # type: ignore[no-untyped-def]
        raise NotImplementedError

    async def check_connection(self) -> None:
        self.checked = True
        if self.error is not None:
            raise self.error

    async def aclose(self) -> None:
        self.closed = True


class FakeFactory:
    """Replaces `rumbo.ai_settings.factory.build_client`: records clients, no network."""

    def __init__(self) -> None:
        self.error: LlmError | None = None
        self.clients: list[FakeClient] = []

    def __call__(self, provider: str, **kwargs: Any) -> FakeClient:
        client = FakeClient(provider, self.error, kwargs)
        self.clients.append(client)
        return client


@pytest.fixture
def fake_factory(monkeypatch: pytest.MonkeyPatch) -> FakeFactory:
    fake = FakeFactory()
    monkeypatch.setattr("rumbo.ai_settings.factory.build_client", fake)
    return fake


@pytest.fixture(autouse=True)
def _fresh_cipher(monkeypatch: pytest.MonkeyPatch):  # type: ignore[no-untyped-def]
    from rumbo.common.crypto import get_cipher
    from rumbo.config import get_settings

    monkeypatch.setenv("RUMBO_SECRET_KEY", "test-secret")
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://x:x@localhost/x")
    monkeypatch.setenv("RUMBO_AI_ALLOW_PRIVATE_URLS", "false")
    get_settings.cache_clear()
    get_cipher.cache_clear()
    yield
    get_cipher.cache_clear()
    get_settings.cache_clear()


async def put(actor: Actor, url: str, json: object = None):  # type: ignore[no-untyped-def]
    return await actor.client.put(url, json=json, headers=actor._headers())
