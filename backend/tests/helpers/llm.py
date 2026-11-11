"""Scripted LLM response builders for tests (no network)."""

from typing import Any

from rumbo.integrations.llm.types import ContentPart, LlmResponse, TextPart, ToolUsePart, Usage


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
