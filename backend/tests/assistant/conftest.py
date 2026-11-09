from __future__ import annotations

import json
from collections.abc import AsyncIterator
from typing import Any

import pytest

from rumbo.integrations.llm.base import LlmClient
from rumbo.integrations.llm.types import (
    Completed,
    ContentPart,
    LlmError,
    LlmRequest,
    LlmResponse,
    LlmStream,
    TextDelta,
    TextPart,
    ToolUsePart,
    Usage,
)
from tests.trips.conftest import Actor, mailer, make_actor, settings

__all__ = ["Actor", "mailer", "make_actor", "settings", "ScriptedClient", "llm", "reply", "tool"]


def reply(*parts: ContentPart | str, stop: str = "end_turn", usage: Usage | None = None):  # type: ignore[no-untyped-def]
    content = [TextPart(text=p) if isinstance(p, str) else p for p in parts]
    return LlmResponse(
        content=content,
        stop_reason=stop,  # type: ignore[arg-type]
        usage=usage or Usage(input_tokens=10, output_tokens=5),
        model="fake",
    )


def tool(name: str, call_id: str = "t1", **input: Any) -> ToolUsePart:
    return ToolUsePart(id=call_id, name=name, input=input)


class ScriptedClient(LlmClient):
    """Plays scripted responses (or raises scripted errors); records every request."""

    provider = "anthropic"

    def __init__(self) -> None:
        self.script: list[LlmResponse | LlmError] = []
        self.repeat: LlmResponse | None = None
        self.requests: list[LlmRequest] = []
        self.closed = 0

    async def complete(self, request: LlmRequest) -> LlmResponse:
        raise NotImplementedError

    def stream(self, request: LlmRequest) -> LlmStream:
        return self._stream(request)

    async def _stream(self, request: LlmRequest) -> AsyncIterator[Any]:
        # Deep copy: the orchestrator keeps appending to its message list.
        self.requests.append(LlmRequest.model_validate(json.loads(request.model_dump_json())))
        item = self.script.pop(0) if self.script else self.repeat
        assert item is not None, "no scripted response left"
        if isinstance(item, LlmError):
            raise item
        for part in item.content:
            if isinstance(part, TextPart):
                yield TextDelta(text=part.text)
        yield Completed(response=item)

    async def check_connection(self) -> None:
        return None

    async def aclose(self) -> None:
        self.closed += 1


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
