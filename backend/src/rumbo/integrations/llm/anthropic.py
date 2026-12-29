"""Anthropic adapter (official ``anthropic`` SDK, Messages API, beta namespace).

Anthropic-only extras used here, per docs/AI_FLOW.md:

* Adaptive thinking is the default on Opus 5.5 and cannot be turned off, so ``thinking`` is
  never sent; ``effort`` (``output_config.effort``) is the control.
* Prompt caching: ``system`` is one block with a cache breakpoint. Tools render before it,
  so tools + system are the cached static prefix; trip data lives in ``messages`` after it.
* Refusal fallback on every call: ``fallbacks="default"`` with the
  ``server-side-fallback-2026-07-01`` beta (both are first-class in the installed SDK,
  on ``client.beta.messages``). ``stop_reason`` is checked before content is read.
* Every request goes through an httpx client from ``create_safe_client`` (SSRF check +
  IP pinning), one client per provider config.
"""

from __future__ import annotations

import base64
from collections.abc import AsyncIterator
from typing import Any

import anthropic
import httpx
from jiter import from_json

from rumbo.integrations.llm.base import (
    LLM_MAX_RESPONSE_BYTES,
    MALFORMED_ANSWER,
    UNEXPECTED_ANSWER,
    AnswerBudget,
    LlmClient,
    add_citation,
    finalize_response,
    redact_sdk_request_logs,
    rejects_image_input,
    require_api_key,
    start_call,
    unexpected_answer,
    watch_responses,
)
from rumbo.integrations.llm.types import (
    Citation,
    Completed,
    ContentPart,
    DocumentPart,
    ImagePart,
    LlmAuthError,
    LlmConnectionError,
    LlmError,
    LlmProviderError,
    LlmQuotaError,
    LlmRateLimitError,
    LlmRequest,
    LlmRequestError,
    LlmResponse,
    LlmStream,
    LlmUnsupportedInputError,
    Message,
    OpaquePart,
    StopReason,
    TextDelta,
    TextPart,
    ToolResultPart,
    ToolUsePart,
    Usage,
)
from rumbo.integrations.url_safety import create_safe_client

redact_sdk_request_logs("anthropic._base_client")

DEFAULT_MODEL = "claude-opus-5-5"
FALLBACK_BETA = "server-side-fallback-2026-07-01"
PROVIDER = "anthropic"
# The SDK refuses non-streaming requests it expects to take over ~10 minutes (a plain
# ValueError from roughly 21k max_tokens). Above this size complete() streams internally.
STREAM_ABOVE_MAX_TOKENS = 16_000

_STOP_REASONS: dict[str, StopReason] = {
    "end_turn": "end_turn",
    "stop_sequence": "end_turn",
    "max_tokens": "max_tokens",
    "tool_use": "tool_use",
    "refusal": "refusal",
}


_DEFAULT_BASE_URL = "https://api.anthropic.com"
# Basic web search: no code-execution dependency (the 2026 versions filter results with it).
WEB_SEARCH_TOOL = "web_search_20250305"
# Blocks of the provider-run search; they never leave the adapter (the search is one-shot).
_SERVER_TOOL_BLOCKS = {"server_tool_use", "web_search_tool_result"}
# Streamed deltas that are joined at the end: delta type -> the field holding the piece.
_DELTA_FIELDS = {
    "text_delta": "text",
    "thinking_delta": "thinking",
    "input_json_delta": "partial_json",
}
_TOOL_INPUT_BLOCKS = {"tool_use", "server_tool_use", "mcp_tool_use"}
_USAGE_FIELDS = (
    "input_tokens",
    "output_tokens",
    "cache_creation_input_tokens",
    "cache_read_input_tokens",
    "server_tool_use",
)


class _StreamedMessage:
    """The final message of a stream, built from its raw events in linear time.

    The SDK's ``messages.stream`` helper appends every delta to a growing string and parses the
    tool input again after each one: quadratic, on the event loop, with a server the user chose.
    """

    def __init__(self) -> None:
        self._message: Any = None
        self._parts: dict[tuple[int, str], list[str]] = {}
        self._budget = AnswerBudget()
        self._stopped = False

    def add(self, event: Any) -> str:
        """Take one event in; return the text it adds to the answer."""
        try:
            return self._add(event)
        except (AttributeError, IndexError, TypeError) as exc:
            error = unexpected_answer(PROVIDER, exc)
        raise error

    def _add(self, event: Any) -> str:
        if event.type == "message_start":
            self._budget.add_model(event.message)
            self._message = event.message
        elif event.type == "content_block_start":
            block = event.content_block
            self._budget.add_model(block)
            self._message.content.append(block)
            if block.type == "fallback":  # names the model that served the answer
                self._message.model = block.to.model
        elif event.type == "content_block_delta":
            return self._delta(event.index, event.delta)
        elif event.type == "message_stop":
            self._stopped = True
        elif event.type == "message_delta":
            self._message.stop_reason = event.delta.stop_reason
            # Usage counts here are totals; an absent one keeps the message_start value.
            for name in _USAGE_FIELDS:
                if (value := getattr(event.usage, name, None)) is not None:
                    setattr(self._message.usage, name, value)
        return ""

    def _delta(self, index: int, delta: Any) -> str:
        block = self._message.content[index]
        if delta.type in _DELTA_FIELDS:
            name = _DELTA_FIELDS[delta.type]
            piece = getattr(delta, name)
            self._budget.add(piece)
            self._parts.setdefault((index, name), []).append(piece)
            return piece if name == "text" and block.type == "text" else ""
        if delta.type == "citations_delta" and block.type == "text":
            if not block.citations:
                block.citations = []
            self._budget.add_model(delta.citation)
            block.citations.append(delta.citation)
        elif delta.type == "signature_delta" and block.type == "thinking":
            self._budget.add(delta.signature)
            block.signature = delta.signature
        return ""

    def partial_usage(self) -> Usage | None:
        """What the provider already reported (message_start, message_delta), else None."""
        usage = getattr(self._message, "usage", None)
        if usage is None:
            return None
        try:
            return _usage(usage)
        except AttributeError, TypeError, ValueError:
            return None

    def finish(self) -> Any:
        error = LlmProviderError(UNEXPECTED_ANSWER)  # a stream without a message
        if self._message is not None and self._stopped:
            try:
                for (index, name), parts in self._parts.items():
                    _join(self._message.content[index], name, "".join(parts))
                self._parts = {}
                return self._message
            except (AttributeError, TypeError, ValueError) as exc:
                error = unexpected_answer(PROVIDER, exc)
        raise error


def _join(block: Any, name: str, joined: str) -> None:
    if name != "partial_json":
        if block.type == name:  # "text" or "thinking"
            setattr(block, name, getattr(block, name) + joined)
    elif block.type in _TOOL_INPUT_BLOCKS and joined:
        # partial mode: an answer cut off by max_tokens keeps what parses
        block.input = from_json(joined.encode(), partial_mode=True)


class AnthropicClient(LlmClient):
    provider = PROVIDER

    def __init__(
        self,
        *,
        api_key: str,
        model: str = DEFAULT_MODEL,
        base_url: str | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        api_key = require_api_key(api_key)
        self.model = model
        self._http = http_client or create_safe_client(max_response_bytes=LLM_MAX_RESPONSE_BYTES)
        # max_retries=1: 429/5xx are not retried in a storm (AI_FLOW.md).
        self._sdk = anthropic.AsyncAnthropic(
            api_key=api_key,
            base_url=base_url or _DEFAULT_BASE_URL,  # explicit: ANTHROPIC_BASE_URL is never read
            http_client=self._http,
            max_retries=1,
        )
        watch_responses(self._http)
        self._sdk._custom_headers = {}  # drop headers injected via ANTHROPIC_CUSTOM_HEADERS

    def __repr__(self) -> str:  # never show the key
        return f"AnthropicClient(model={self.model!r})"

    @property
    def supports_web_search(self) -> bool:
        return True

    async def aclose(self) -> None:
        await self._http.aclose()

    async def complete(self, request: LlmRequest) -> LlmResponse:
        self.check_web_search(request)
        params = self._params(request)  # outside the try: our errors stay ours
        responses = start_call()
        collected = _StreamedMessage()
        try:
            if request.max_tokens > STREAM_ABOVE_MAX_TOKENS:
                async for _ in self._read_stream(params, collected):
                    pass
                message = collected.finish()
            else:
                raw = await self._sdk.beta.messages.with_raw_response.create(**params)
                # Counted on the body, before the SDK parses it (tool input included).
                AnswerBudget().add(raw.text)
                message = raw.parse()
            response = _to_response(message, request)
        except (anthropic.AnthropicError, httpx.HTTPError) as exc:
            error = _map_error(exc, request)
        except LlmError as exc:  # the answer is too large or ended without its final event
            error = exc
        except MALFORMED_ANSWER as exc:
            if not responses:
                raise  # nothing received: a bug in building the request
            error = unexpected_answer(PROVIDER, exc)
        else:
            return finalize_response(response, request)
        # Raised outside the except block so the SDK error (its request carries the API key
        # header) is neither __cause__ nor __context__ of the mapped error.
        _bill_partial(error, collected)
        raise error

    def stream(self, request: LlmRequest) -> LlmStream:
        return self._stream(request)

    async def _stream(self, request: LlmRequest) -> AsyncIterator[TextDelta | Completed]:
        self.check_web_search(request)
        error: LlmError | None = None
        collected = _StreamedMessage()
        params = self._params(request)
        responses = start_call()
        try:
            async for text in self._read_stream(params, collected):
                yield TextDelta(text=text)
            response = _to_response(collected.finish(), request)
        except (anthropic.AnthropicError, httpx.HTTPError) as exc:
            error = _map_error(exc, request)
        except LlmError as exc:  # the answer is too large or ended without its final event
            error = exc
        except MALFORMED_ANSWER as exc:
            if not responses:
                raise  # nothing received: a bug in building the request
            error = unexpected_answer(PROVIDER, exc)
        if error is not None:
            # Raised outside the except block so the SDK error (its request carries the API key
            # header) is neither __cause__ nor __context__ of the mapped error.
            _bill_partial(error, collected)
            raise error
        yield Completed(response=finalize_response(response, request))

    async def _read_stream(
        self, params: dict[str, Any], collected: _StreamedMessage
    ) -> AsyncIterator[str]:
        """Feed the raw events into ``collected``; yield the text deltas."""
        events = await self._sdk.beta.messages.create(**params, stream=True)
        async with events:
            async for event in events:
                if text := collected.add(event):
                    yield text

    async def check_connection(self) -> None:
        request = LlmRequest(
            system="Reply with ok.",
            messages=[Message(role="user", content="ping")],
            max_tokens=16,
            effort="low",
        )
        await self.complete(request)

    def _params(self, request: LlmRequest) -> dict[str, Any]:
        output_config: dict[str, Any] = {}
        if request.effort is not None:
            output_config["effort"] = request.effort
        if request.response_schema is not None:
            output_config["format"] = {
                "type": "json_schema",
                "schema": anthropic.transform_schema(request.response_schema),
            }
        params: dict[str, Any] = {
            "model": self.model,
            "max_tokens": request.max_tokens,
            "system": [
                {
                    "type": "text",
                    "text": request.system,
                    "cache_control": {"type": "ephemeral"},
                }
            ],
            "messages": [_message(m) for m in request.messages],
            "fallbacks": "default",
            "betas": [FALLBACK_BETA],
        }
        if request.tools:
            params["tools"] = [t.model_dump() for t in request.tools]
        if request.web_search:
            tool: dict[str, Any] = {"type": WEB_SEARCH_TOOL, "name": "web_search"}
            if request.web_search_max_uses is not None:
                tool["max_uses"] = request.web_search_max_uses
            if request.web_search_allowed_domains:
                tool["allowed_domains"] = request.web_search_allowed_domains
            params["tools"] = [tool]
        if output_config:
            params["output_config"] = output_config
        return params


def _message(message: Message) -> dict[str, Any]:
    if isinstance(message.content, str):
        return {"role": message.role, "content": message.content}
    blocks = [b for part in message.content if (b := _block(part)) is not None]
    return {"role": message.role, "content": blocks}


def _block(part: ContentPart) -> dict[str, Any] | None:
    if isinstance(part, TextPart):
        return {"type": "text", "text": part.text}
    if isinstance(part, DocumentPart):
        return {
            "type": "document",
            "source": {
                "type": "base64",
                "media_type": part.media_type,
                "data": base64.b64encode(part.data).decode("ascii"),
            },
        }
    if isinstance(part, ImagePart):
        return {
            "type": "image",
            "source": {
                "type": "base64",
                "media_type": part.media_type,
                "data": base64.b64encode(part.data).decode("ascii"),
            },
        }
    if isinstance(part, ToolUsePart):
        return {"type": "tool_use", "id": part.id, "name": part.name, "input": part.input}
    if isinstance(part, ToolResultPart):
        return {
            "type": "tool_result",
            "tool_use_id": part.tool_use_id,
            "content": part.content,
            "is_error": part.is_error,
        }
    if part.provider == PROVIDER:
        return part.data
    return None


def _to_response(message: Any, request: LlmRequest) -> LlmResponse:
    content: list[ContentPart] = []
    citations: list[Citation] = []
    for block in message.content:
        if block.type == "text":
            content.append(TextPart(text=block.text))
            for cite in getattr(block, "citations", None) or []:
                if cite.type == "web_search_result_location":
                    add_citation(citations, cite.url, cite.title)
        elif block.type in _SERVER_TOOL_BLOCKS:
            # Search results count as sources too; error results carry no list.
            results = getattr(block, "content", None)
            if block.type == "web_search_tool_result" and isinstance(results, list):
                for result in results:
                    add_citation(citations, getattr(result, "url", None), result.title)
        elif block.type == "tool_use":
            content.append(ToolUsePart(id=block.id, name=block.name, input=dict(block.input)))
        else:  # thinking / redacted_thinking / server tools: round-trip unchanged
            content.append(
                OpaquePart(provider=PROVIDER, data=block.model_dump(mode="json", exclude_none=True))
            )
    return LlmResponse(
        content=content,
        stop_reason=_STOP_REASONS.get(message.stop_reason or "", "other"),
        usage=_usage(message.usage),
        model=message.model,
        citations=citations,
        web_search_filter_applied=bool(request.web_search_allowed_domains),
    )


def _bill_partial(error: LlmError, collected: _StreamedMessage) -> None:
    """Attach what the stream reported before it failed, unless the error already has a count."""
    if error.usage is None:
        error.usage = collected.partial_usage()


def _usage(usage: Any) -> Usage:
    return Usage(
        input_tokens=usage.input_tokens or 0,
        output_tokens=usage.output_tokens or 0,
        cache_read_tokens=usage.cache_read_input_tokens or 0,
        cache_write_tokens=usage.cache_creation_input_tokens or 0,
        web_searches=_web_searches(usage),
    )


def _web_searches(usage: Any) -> int:
    server = getattr(usage, "server_tool_use", None)
    return (getattr(server, "web_search_requests", 0) or 0) if server else 0


def _in_stream_error_type(exc: anthropic.APIStatusError) -> str | None:
    """Type of an SSE ``error`` event inside a 200 stream (the SDK raises it as a status error)."""
    if exc.status_code >= 400 or not isinstance(exc.body, dict):
        return None
    error = exc.body.get("error")
    kind = error.get("type") if isinstance(error, dict) else None
    return kind if isinstance(kind, str) else None


def _map_error(exc: anthropic.AnthropicError | httpx.HTTPError, request: LlmRequest) -> LlmError:
    """Translate SDK errors. Messages are generic: nothing from the request is echoed.

    ``httpx.HTTPError`` comes raw while a stream is read, outside the SDK's wrapping.
    """
    if isinstance(exc, httpx.TimeoutException):
        return LlmConnectionError("The AI provider timed out.")
    if isinstance(exc, httpx.HTTPError):
        return LlmConnectionError("Could not connect to the AI provider.")
    if isinstance(exc, anthropic.APITimeoutError):
        return LlmConnectionError("The AI provider timed out.")
    if isinstance(exc, anthropic.APIConnectionError):
        return LlmConnectionError("Could not connect to the AI provider.")
    if isinstance(exc, anthropic.APIStatusError):
        status = exc.status_code
        stream_error = _in_stream_error_type(exc)
        if stream_error in ("overloaded_error", "api_error"):
            return LlmProviderError("The AI provider failed.")
        if stream_error == "rate_limit_error":
            return LlmRateLimitError("The AI provider rate limit was reached.")
        if stream_error in ("authentication_error", "permission_error"):
            return LlmAuthError("The AI provider rejected the API key.")
        if stream_error == "billing_error":
            return LlmQuotaError("The AI account is out of credit.")
        if rejects_image_input(request, status, str(exc)):
            return LlmUnsupportedInputError("The AI model cannot read image input.")
        if status == 401:
            return LlmAuthError("The AI provider rejected the API key.")
        if status == 429:
            return LlmRateLimitError("The AI provider rate limit was reached.")
        if status == 402 or "credit balance" in str(exc).lower():
            return LlmQuotaError("The AI account is out of credit.")
        if status >= 500:
            return LlmProviderError(f"The AI provider failed (HTTP {status}).")
        if stream_error == "invalid_request_error":
            return LlmRequestError("The AI provider rejected the request.")
        return LlmRequestError(f"The AI provider rejected the request (HTTP {status}).")
    return LlmProviderError("Unexpected AI provider error.")
