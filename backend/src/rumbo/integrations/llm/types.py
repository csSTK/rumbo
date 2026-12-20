"""Provider-neutral types and errors for the ``LlmClient`` contract.

Features (planner, bookings, assistant) only see these types; each adapter
(Anthropic, OpenAI-compatible, Gemini) translates them to its own wire format.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from typing import Any, Literal

from pydantic import BaseModel, Field

Effort = Literal["low", "medium", "high"]
StopReason = Literal["end_turn", "max_tokens", "tool_use", "refusal", "other"]


class TextPart(BaseModel):
    type: Literal["text"] = "text"
    text: str


class ToolUsePart(BaseModel):
    """The model asks us to run a tool."""

    type: Literal["tool_use"] = "tool_use"
    id: str
    name: str
    input: dict[str, Any]


class ToolResultPart(BaseModel):
    """Our answer to a ``ToolUsePart`` (user turn)."""

    type: Literal["tool_result"] = "tool_result"
    tool_use_id: str
    content: str
    is_error: bool = False


class OpaquePart(BaseModel):
    """Provider-specific block (e.g. signed thinking) that must be sent back unchanged.

    Adapters of other providers skip parts whose ``provider`` is not theirs.
    """

    type: Literal["opaque"] = "opaque"
    provider: str
    data: dict[str, Any]


class DocumentPart(BaseModel):
    """A PDF the model reads natively (user turn). The bytes are untrusted input; callers bound
    their size before building the part."""

    type: Literal["document"] = "document"
    media_type: Literal["application/pdf"] = "application/pdf"
    data: bytes
    name: str = "document.pdf"


class ImagePart(BaseModel):
    """An image the model reads natively (user turn). The bytes are untrusted input; callers
    bound their size before building the part. ``repr`` never shows the bytes."""

    type: Literal["image"] = "image"
    media_type: Literal["image/jpeg", "image/png", "image/webp"]
    data: bytes

    def __repr__(self) -> str:
        return f"ImagePart(media_type={self.media_type!r}, size={len(self.data)})"

    __str__ = __repr__


ContentPart = TextPart | ToolUsePart | ToolResultPart | DocumentPart | ImagePart | OpaquePart


class Message(BaseModel):
    role: Literal["user", "assistant"]
    content: str | list[ContentPart]


class ToolSpec(BaseModel):
    name: str
    description: str
    input_schema: dict[str, Any]


class Usage(BaseModel):
    """Token counts, normalized across providers to the Anthropic meaning.

    ``input_tokens`` counts only uncached input: cache reads and cache writes are reported
    separately and are **not** included (adapters subtract them where the provider's own
    prompt count includes them, e.g. OpenAI ``prompt_tokens``, Gemini ``promptTokenCount``).
    ``output_tokens`` includes reasoning/thinking tokens. Providers that report no cache
    writes leave ``cache_write_tokens`` at 0.
    """

    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    cache_write_tokens: int = 0
    # Web searches the provider ran for this call (billed to the user's key); 0 without search.
    web_searches: int = 0


class Citation(BaseModel):
    """A web source the provider cites for a web-search answer. Always an https URL taken from
    the provider's own citation metadata, never from model-written text."""

    url: str
    title: str


class LlmRequest(BaseModel):
    """One call. ``system`` (+ ``tools`` + the schema) is the static, cacheable part;
    trip data and the user's request belong in ``messages``."""

    system: str
    messages: list[Message]
    tools: list[ToolSpec] = Field(default_factory=list)
    # Pydantic model the output must satisfy (JSON-schema output, validated after).
    response_schema: type[BaseModel] | None = None
    max_tokens: int = 4096
    effort: Effort | None = None
    # Let the provider search the web for this call (its built-in tool). Only for clients with
    # ``supports_web_search``; cannot be combined with ``tools``.
    web_search: bool = False
    # Upper bound of searches where the provider supports one (Anthropic); others ignore it.
    web_search_max_uses: int | None = Field(default=None, ge=1)
    # Bare domains (no scheme) the search may use, where the provider can filter (Anthropic,
    # OpenAI); Gemini cannot and ignores it (``LlmResponse.web_search_filter_applied``).
    # Only with ``web_search``; an empty list means no filter.
    web_search_allowed_domains: list[str] | None = None


class LlmResponse(BaseModel):
    content: list[ContentPart]
    stop_reason: StopReason
    usage: Usage
    model: str
    # Set when ``response_schema`` was given and the output validated.
    parsed: BaseModel | None = None
    # Sources of a web-search call (https only, deduplicated); empty without search.
    citations: list[Citation] = Field(default_factory=list)
    # True when an allowed-domains filter was sent to the provider; False when none was
    # requested or the provider cannot filter.
    web_search_filter_applied: bool = False

    @property
    def text(self) -> str:
        return "".join(p.text for p in self.content if isinstance(p, TextPart))

    @property
    def tool_calls(self) -> list[ToolUsePart]:
        return [p for p in self.content if isinstance(p, ToolUsePart)]


class TextDelta(BaseModel):
    type: Literal["text_delta"] = "text_delta"
    text: str


class Completed(BaseModel):
    """Last stream event: the full response (usage, stop_reason, parsed output)."""

    type: Literal["completed"] = "completed"
    response: LlmResponse


StreamEvent = TextDelta | Completed
LlmStream = AsyncIterator[StreamEvent]


class LlmError(Exception):
    """Base error. Messages never contain the API key or prompt contents.

    ``usage`` is set only on errors raised after the provider answered (refusal, truncation,
    invalid output): the token and search counts it billed, nothing else of the response.
    """

    def __init__(self, *args: object, usage: Usage | None = None) -> None:
        super().__init__(*args)
        self.usage = usage


class LlmAuthError(LlmError):
    """Provider rejected the key (401). The caller marks the config ``invalid``."""


class LlmRateLimitError(LlmError):
    """Rate limited (429). Do not retry in a storm."""


class LlmQuotaError(LlmRateLimitError):
    """Out of credit / quota."""


class LlmConnectionError(LlmError):
    """Network failure, timeout, or the URL was blocked by the SSRF check."""


class LlmProviderError(LlmError):
    """Provider-side failure (5xx, overloaded) or an unexpected response."""


class LlmRequestError(LlmError):
    """Provider rejected the request itself (400/403/404/422)."""


class LlmUnsupportedInputError(LlmRequestError):
    """The model cannot read this input (e.g. an image sent to a text-only model)."""


class LlmWebSearchUnsupportedError(LlmError):
    """``web_search`` was requested from a client that cannot search the web (provider or
    endpoint without a built-in search tool). Raised before any request is sent."""


class LlmRefusalError(LlmError):
    """The model refused (also after server-side fallback); no content to read."""


class LlmTruncatedError(LlmError):
    """``max_tokens`` was hit, so structured output is incomplete."""


class LlmOutputError(LlmError):
    """Output did not validate against ``response_schema``."""
