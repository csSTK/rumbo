"""OpenAI-compatible adapter (official ``openai`` SDK, Chat Completions API).

Works with OpenAI, OpenRouter, NVIDIA, Ollama and any server speaking the Chat Completions
wire format. The user supplies the base URL and the model; there is no default for either.

* Tool calling uses ``tools`` (function tools); JSON output uses
  ``response_format={"type": "json_schema", "strict": true}`` with the schema made strict by
  the SDK helper. The result is always validated with Pydantic afterwards.
* Anthropic-only extras (prompt caching, refusal fallback, ``effort``) are skipped:
  ``effort`` maps to ``reasoning_effort``, which non-reasoning models reject, so it is not sent.
* ``max_completion_tokens`` is sent (``max_tokens`` is rejected by OpenAI's newer models).
* Every request goes through an httpx client from ``create_safe_client`` (SSRF check +
  IP pinning), one client per provider config.
"""

from __future__ import annotations

import base64
import json
import uuid
from collections.abc import AsyncIterator
from dataclasses import dataclass, field
from typing import Any, cast
from urllib.parse import urlparse

import httpx
import openai
from openai.lib._pydantic import to_strict_json_schema
from pydantic import ValidationError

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
    LlmOutputError,
    LlmProviderError,
    LlmQuotaError,
    LlmRateLimitError,
    LlmRequest,
    LlmRequestError,
    LlmResponse,
    LlmStream,
    LlmTruncatedError,
    LlmUnsupportedInputError,
    Message,
    StopReason,
    TextDelta,
    TextPart,
    ToolResultPart,
    ToolUsePart,
    Usage,
)
from rumbo.integrations.url_safety import UnsafeUrlError, create_safe_client

redact_sdk_request_logs("openai._base_client")
PROVIDER = "openai_compatible"
# Only the official endpoint serves the built-in web search tool (Responses API); other
# OpenAI-compatible servers (OpenRouter, Ollama, ...) do not, so they are unsupported.
OFFICIAL_HOST = "api.openai.com"

_FINISH_REASONS: dict[str, StopReason] = {
    "stop": "end_turn",
    "length": "max_tokens",
    "tool_calls": "tool_use",
    "function_call": "tool_use",
    "content_filter": "refusal",
}


@dataclass
class _CallParts:
    """One streamed tool call; the deltas are joined once (appending to a str is quadratic)."""

    id: str = ""
    name: list[str] = field(default_factory=list)
    args: list[str] = field(default_factory=list)


class OpenAICompatibleClient(LlmClient):
    provider = PROVIDER

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str,
        model: str,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        api_key = require_api_key(api_key)
        self.model = model
        self._http = http_client or create_safe_client(max_response_bytes=LLM_MAX_RESPONSE_BYTES)
        # max_retries=1: 429/5xx are not retried in a storm (AI_FLOW.md).
        # openai 3 is typed for httpx2 but still accepts an httpx client at runtime; ours
        # carries the SSRF check and IP pinning, so it stays.
        self._sdk = openai.AsyncOpenAI(
            api_key=api_key, base_url=base_url, http_client=cast(Any, self._http), max_retries=1
        )
        watch_responses(self._http)
        # The SDK fills these from OPENAI_ORG_ID / OPENAI_PROJECT_ID / OPENAI_CUSTOM_HEADERS.
        self._sdk.organization = None
        self._sdk.project = None
        self._sdk._custom_headers = {}
        self._official = (urlparse(base_url).hostname or "").lower() == OFFICIAL_HOST

    def __repr__(self) -> str:  # never show the key
        return f"OpenAICompatibleClient(model={self.model!r})"

    @property
    def supports_web_search(self) -> bool:
        return self._official

    async def aclose(self) -> None:
        await self._http.aclose()

    async def complete(self, request: LlmRequest) -> LlmResponse:
        self.check_web_search(request)
        # Outside the try: an error while building the request stays ours.
        params = self._search_params(request) if request.web_search else self._params(request)
        responses = start_call()
        try:
            if request.web_search:
                result = await self._sdk.responses.create(**params)
                response = _search_response(result, self.model).model_copy(
                    update={"web_search_filter_applied": bool(request.web_search_allowed_domains)}
                )
            else:
                completion = await self._sdk.chat.completions.create(**params)
                response = _to_response(completion, self.model)
        except (openai.OpenAIError, httpx.HTTPError, UnsafeUrlError) as exc:
            error = _map_error(exc, request)
        except MALFORMED_ANSWER as exc:
            if not responses:
                raise  # nothing received: a bug in building the request
            error = unexpected_answer(PROVIDER, exc)
        else:
            return finalize_response(response, request)
        # Raised outside the except block so the SDK error (its request carries the API key
        # header) is neither __cause__ nor __context__ of the mapped error.
        raise error

    def stream(self, request: LlmRequest) -> LlmStream:
        return self._stream(request)

    async def _stream(self, request: LlmRequest) -> AsyncIterator[TextDelta | Completed]:
        self.check_web_search(request)
        if request.web_search:
            # Searches are one-shot sub-calls: no token streaming, one delta then the result.
            response = await self.complete(request)
            if response.text:
                yield TextDelta(text=response.text)
            yield Completed(response=response)
            return
        text: list[str] = []
        calls: dict[int, _CallParts] = {}
        finish: str | None = None
        refusal = False
        error: LlmError | None = None
        usage: Any = None
        model = self.model
        budget = AnswerBudget()
        params = self._params(request)
        responses = start_call()
        try:
            stream = await self._sdk.chat.completions.create(
                **params,
                stream=True,
                stream_options={"include_usage": True},
            )
            async with stream:
                async for chunk in stream:
                    model = chunk.model or model
                    if chunk.usage is not None:
                        usage = chunk.usage
                    for choice in chunk.choices:
                        delta = choice.delta
                        if delta.content:
                            budget.add(delta.content)
                            text.append(delta.content)
                            yield TextDelta(text=delta.content)
                        if getattr(delta, "refusal", None):
                            refusal = True
                        for tc in delta.tool_calls or []:
                            if tc.index not in calls:
                                budget.add("", is_object=True)
                            slot = calls.setdefault(tc.index, _CallParts())
                            if tc.id:
                                budget.add(tc.id)
                                slot.id = tc.id
                            if tc.function is not None:
                                if tc.function.name:
                                    budget.add(tc.function.name)
                                    slot.name.append(tc.function.name)
                                if tc.function.arguments:
                                    budget.add(tc.function.arguments)
                                    slot.args.append(tc.function.arguments)
                        finish = choice.finish_reason or finish
            if finish is None and not calls:  # empty, or cut off before its last chunk
                raise LlmProviderError(
                    UNEXPECTED_ANSWER, usage=_partial_usage(usage) if usage is not None else None
                )
            content: list[ContentPart] = []
            if text:
                content.append(TextPart(text="".join(text)))
            content.extend(
                _tool_use(c.id, "".join(c.name), "".join(c.args), finish, _usage(usage))
                for _, c in sorted(calls.items())
            )
            response = LlmResponse(
                content=content,
                stop_reason=_stop_reason(finish, refusal, has_tool_calls=bool(calls)),
                usage=_usage(usage),
                model=model,
            )
        except (openai.OpenAIError, httpx.HTTPError, UnsafeUrlError) as exc:
            error = _map_error(exc, request)
        except LlmError as exc:  # the answer is too large or ended without its final event
            error = exc
        except MALFORMED_ANSWER as exc:
            if not responses:
                raise  # nothing received: a bug in building the request
            error = unexpected_answer(PROVIDER, exc)
        if error is not None:
            if error.usage is None and usage is not None:  # the usage chunk came before it failed
                error.usage = _partial_usage(usage)
            # Raised outside the except block: the SDK error (request with the API key header)
            # must not be __context__.
            raise error
        yield Completed(response=finalize_response(response, request))

    async def check_connection(self) -> None:
        request = LlmRequest(
            system="Reply with ok.",
            messages=[Message(role="user", content="ping")],
            max_tokens=16,
        )
        await self.complete(request)

    def _params(self, request: LlmRequest) -> dict[str, Any]:
        messages: list[dict[str, Any]] = [{"role": "system", "content": request.system}]
        for message in request.messages:
            messages.extend(_messages(message))
        params: dict[str, Any] = {
            "model": self.model,
            "max_completion_tokens": request.max_tokens,
            "messages": messages,
        }
        if request.tools:
            params["tools"] = [
                {
                    "type": "function",
                    "function": {
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.input_schema,
                    },
                }
                for t in request.tools
            ]
        if request.response_schema is not None:
            schema = request.response_schema
            params["response_format"] = {
                "type": "json_schema",
                "json_schema": {
                    "name": schema.__name__,
                    "strict": True,
                    "schema": to_strict_json_schema(schema),
                },
            }
        return params

    def _search_params(self, request: LlmRequest) -> dict[str, Any]:
        """Responses API request with the built-in ``web_search`` tool (text-only input)."""
        if any(
            isinstance(part, (ImagePart, DocumentPart))
            for message in request.messages
            if not isinstance(message.content, str)
            for part in message.content
        ):
            raise LlmRequestError("Web search accepts text input only (no images or documents).")
        items = [m for message in request.messages for m in _messages(message)]
        web_tool: dict[str, Any] = {"type": "web_search"}
        if request.web_search_allowed_domains:
            web_tool["filters"] = {"allowed_domains": request.web_search_allowed_domains}
        params: dict[str, Any] = {
            "model": self.model,
            "instructions": request.system,
            "input": items,
            "max_output_tokens": request.max_tokens,
            "tools": [web_tool],
            "store": False,
        }
        if request.web_search_max_uses is not None:
            params["max_tool_calls"] = request.web_search_max_uses
        if request.response_schema is not None:
            schema = request.response_schema
            params["text"] = {
                "format": {
                    "type": "json_schema",
                    "name": schema.__name__,
                    "strict": True,
                    "schema": to_strict_json_schema(schema),
                }
            }
        return params


def _search_response(result: Any, fallback_model: str) -> LlmResponse:
    texts: list[str] = []
    citations: list[Citation] = []
    searches = 0
    refusal = False
    budget = AnswerBudget()
    for item in result.output or []:
        if item.type == "web_search_call":
            searches += 1
        elif item.type == "message":
            for part in item.content:
                if part.type == "output_text":
                    budget.add(part.text)
                    texts.append(part.text)
                    for note in part.annotations or []:
                        if note.type == "url_citation":
                            add_citation(citations, note.url, note.title)
                elif part.type == "refusal":
                    refusal = True
    incomplete = getattr(result.incomplete_details, "reason", None)
    if refusal or incomplete == "content_filter":
        stop: StopReason = "refusal"
    elif incomplete == "max_output_tokens":
        stop = "max_tokens"
    else:
        stop = "end_turn" if result.status in (None, "completed") else "other"
    usage = result.usage
    cached = (getattr(usage.input_tokens_details, "cached_tokens", 0) or 0) if usage else 0
    return LlmResponse(
        content=[TextPart(text="".join(texts))] if texts else [],
        stop_reason=stop,
        usage=Usage(
            input_tokens=max((usage.input_tokens or 0) - cached, 0) if usage else 0,
            output_tokens=(usage.output_tokens or 0) if usage else 0,
            cache_read_tokens=cached,
            web_searches=searches,
        ),
        model=result.model or fallback_model,
        citations=citations,
    )


def _messages(message: Message) -> list[dict[str, Any]]:
    if isinstance(message.content, str):
        return [{"role": message.role, "content": message.content}]
    text = "".join(p.text for p in message.content if isinstance(p, TextPart))
    documents = [p for p in message.content if isinstance(p, DocumentPart)]
    images = [p for p in message.content if isinstance(p, ImagePart)]
    out: list[dict[str, Any]] = []
    # Tool results must directly follow the assistant's tool calls: they go first.
    for part in message.content:
        if isinstance(part, ToolResultPart):
            body = f"Error: {part.content}" if part.is_error else part.content
            out.append({"role": "tool", "tool_call_id": part.tool_use_id, "content": body})
    tool_calls = [
        {
            "id": p.id,
            "type": "function",
            "function": {"name": p.name, "arguments": json.dumps(p.input)},
        }
        for p in message.content
        if isinstance(p, ToolUsePart)
    ]
    if tool_calls:
        out.append({"role": "assistant", "content": text or None, "tool_calls": tool_calls})
    elif documents or images:
        blocks: list[dict[str, Any]] = [{"type": "text", "text": text}] if text else []
        blocks += [
            {
                "type": "file",
                "file": {
                    "filename": d.name,
                    "file_data": "data:application/pdf;base64,"
                    + base64.b64encode(d.data).decode("ascii"),
                },
            }
            for d in documents
        ]
        blocks += [
            {
                "type": "image_url",
                "image_url": {
                    "url": f"data:{i.media_type};base64,{base64.b64encode(i.data).decode('ascii')}"
                },
            }
            for i in images
        ]
        out.append({"role": message.role, "content": blocks})
    elif text:
        out.append({"role": message.role, "content": text})
    return out


def _tool_use(
    call_id: str, name: str, arguments: str, finish: str | None, usage: Usage
) -> ToolUsePart:
    try:
        args = json.loads(arguments or "{}")
        if call_id == "":  # a stream that sent no id; a null id stays malformed
            call_id = f"call_{uuid.uuid4().hex[:24]}"
        return ToolUsePart(id=call_id, name=name, input=args)
    except ValueError, ValidationError:
        pass
    # The provider answered and billed the call, so the error carries its usage. Never include the
    # arguments: they are model output and may echo user data. Raised outside the except block so
    # the validation error (which holds them) is not ``__context__``.
    if finish == "length":  # cut off inside the arguments
        raise LlmTruncatedError("The output hit max_tokens before it was complete.", usage=usage)
    raise LlmOutputError("The model returned invalid tool arguments.", usage=usage)


def _stop_reason(finish: str | None, refusal: bool, has_tool_calls: bool) -> StopReason:
    if refusal:
        return "refusal"
    # Some servers (Ollama, OpenRouter) send finish_reason "stop" (or none) together with tool
    # calls. Truncation ("length") still wins, as it does for the Anthropic adapter.
    if has_tool_calls and finish in (None, "", "stop"):
        return "tool_use"
    return _FINISH_REASONS.get(finish or "", "other")


def _partial_usage(usage: Any) -> Usage | None:
    """Usage of a stream that failed; a malformed count (hostile server) means no usage."""
    try:
        return _usage(usage)
    except MALFORMED_ANSWER:
        return None


def _usage(usage: Any) -> Usage:
    """``input_tokens`` excludes cache reads and writes (the Anthropic meaning); OpenAI's
    ``prompt_tokens`` includes them."""
    if usage is None:
        return Usage()
    details = getattr(usage, "prompt_tokens_details", None)
    read = (getattr(details, "cached_tokens", None) or 0) if details else 0
    write = (getattr(details, "cache_write_tokens", None) or 0) if details else 0
    return Usage(
        input_tokens=max((usage.prompt_tokens or 0) - read - write, 0),
        output_tokens=usage.completion_tokens or 0,
        cache_read_tokens=read,
        cache_write_tokens=write,
    )


def _to_response(completion: Any, fallback_model: str) -> LlmResponse:
    if not completion.choices:
        raise LlmProviderError("The AI provider returned no choices.")
    choice = completion.choices[0]
    message = choice.message
    content: list[ContentPart] = []
    budget = AnswerBudget()
    if message.content:
        budget.add(message.content)
        content.append(TextPart(text=message.content))
    for call in message.tool_calls or []:
        if call.type == "function":
            # A missing field counts as nothing; ``_tool_use`` judges the real value.
            budget.add(call.id or "", is_object=True)
            budget.add(call.function.name or "")
            budget.add(call.function.arguments or "")
            content.append(
                _tool_use(
                    call.id,
                    call.function.name,
                    call.function.arguments,
                    choice.finish_reason,
                    _usage(completion.usage),
                )
            )
    return LlmResponse(
        content=content,
        stop_reason=_stop_reason(
            choice.finish_reason,
            bool(getattr(message, "refusal", None)),
            has_tool_calls=any(isinstance(p, ToolUsePart) for p in content),
        ),
        usage=_usage(completion.usage),
        model=completion.model or fallback_model,
    )


def _map_error(exc: Exception, request: LlmRequest) -> LlmError:
    """Translate SDK errors. Messages are generic: nothing from the request is echoed."""
    if isinstance(exc, LlmError):
        return exc
    if isinstance(exc, UnsafeUrlError):
        return LlmConnectionError("The AI provider URL is not allowed.")
    if isinstance(exc, openai.APITimeoutError | httpx.TimeoutException):
        return LlmConnectionError("The AI provider timed out.")
    if isinstance(exc, openai.APIConnectionError | httpx.HTTPError):
        return LlmConnectionError("Could not connect to the AI provider.")
    if isinstance(exc, openai.APIStatusError):
        status = exc.status_code
        if rejects_image_input(request, status, str(exc)):
            return LlmUnsupportedInputError("The AI model cannot read image input.")
        if status in (401, 403):
            return LlmAuthError("The AI provider rejected the API key.")
        if status == 402 or (status == 429 and _is_quota(exc)):
            return LlmQuotaError("The AI account is out of credit.")
        if status == 429:
            return LlmRateLimitError("The AI provider rate limit was reached.")
        if status >= 500:
            return LlmProviderError(f"The AI provider failed (HTTP {status}).")
        return LlmRequestError(f"The AI provider rejected the request (HTTP {status}).")
    return LlmProviderError("Unexpected AI provider error.")


def _is_quota(exc: openai.APIStatusError) -> bool:
    return exc.code == "insufficient_quota" or "insufficient_quota" in str(exc).lower()
