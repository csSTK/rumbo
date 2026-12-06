"""Scripted LLM response builders and fake clients for tests (no network)."""

import json
from collections.abc import AsyncIterator
from typing import Any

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
    web_search_supported = False  # tests set it on the instance or a subclass

    @property
    def supports_web_search(self) -> bool:
        return self.web_search_supported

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


class DraftClient(ScriptedClient):
    """Records requests without serializing them (they carry a response_schema class)."""

    async def _stream(self, request: LlmRequest):  # type: ignore[no-untyped-def]
        self.requests.append(request.model_copy(update={"messages": list(request.messages)}))
        item = self.script.pop(0) if self.script else self.repeat
        assert item is not None, "no scripted response left"
        if isinstance(item, LlmError):
            raise item
        for part in item.content:
            if isinstance(part, TextPart):
                yield TextDelta(text=part.text)
        yield Completed(response=item)
