from __future__ import annotations

import pytest

from tests.helpers.llm import ScriptedClient, reply, tool
from tests.trips.conftest import Actor, mailer, make_actor, settings

__all__ = ["Actor", "mailer", "make_actor", "settings", "ScriptedClient", "llm", "reply", "tool"]


@pytest.fixture(autouse=True)
def _fresh_cipher(monkeypatch: pytest.MonkeyPatch):  # type: ignore[no-untyped-def]
    from rumbo.common.crypto import get_cipher
    from rumbo.config import get_settings

    monkeypatch.setenv("RUMBO_SECRET_KEY", "test-secret")
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://x:x@localhost/x")
    get_settings.cache_clear()
    get_cipher.cache_clear()
    yield
    get_cipher.cache_clear()
    get_settings.cache_clear()


@pytest.fixture
def llm(monkeypatch: pytest.MonkeyPatch) -> ScriptedClient:
    client = ScriptedClient()
    monkeypatch.setattr("rumbo.ai_settings.factory.build_client", lambda provider, **kw: client)
    return client
