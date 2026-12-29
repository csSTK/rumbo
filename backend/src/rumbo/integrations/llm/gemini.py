"""Google Gemini adapter (official ``google-genai`` SDK, Gemini Developer API).

* Tool calling uses ``function_declarations`` (``parameters_json_schema``); JSON output uses
  ``response_mime_type="application/json"`` with ``response_json_schema``. The result is
  always validated with Pydantic afterwards.
* Gemini function calls carry no result id in every API version, so ``ToolUsePart.id`` is the
  id Gemini sent or a generated unique ``call_<hex>``; results are matched back to the
  name of the latest call with that id before them. A call's ``thought_signature`` (required
  by Gemini 3 when the call is sent back) travels in an ``OpaquePart(provider="gemini")`` right
  after its ``ToolUsePart``.
* Anthropic-only extras (prompt caching, refusal fallback, ``effort``) are skipped.
* Every request goes through an httpx client from ``create_safe_client`` (SSRF check +
  IP pinning), one client per provider config, handed to the SDK via ``HttpOptions``.
"""

from __future__ import annotations

import base64
import binascii
import uuid
from collections.abc import AsyncIterator
from typing import Any

import httpx
from google import genai
from google.genai import errors as genai_errors
from google.genai import types as gt

from rumbo.integrations.llm.base import (
    LLM_MAX_RESPONSE_BYTES,
    MALFORMED_ANSWER,
    UNEXPECTED_ANSWER,
    AnswerBudget,
    LlmClient,
    add_citation,
    finalize_response,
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
from rumbo.integrations.url_safety import UnsafeUrlError, create_safe_client

PROVIDER = "gemini"

_REFUSAL_FINISH = {
    "SAFETY",
    "RECITATION",
    "BLOCKLIST",
    "PROHIBITED_CONTENT",
    "SPII",
    "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT",
    "IMAGE_RECITATION",
}


_DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com/"


class GeminiClient(LlmClient):
    provider = PROVIDER

    def __init__(
        self,
        *,
        api_key: str,
        model: str,
        base_url: str | None = None,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        api_key = require_api_key(api_key)
        self.model = model
        self._http = http_client or create_safe_client(max_response_bytes=LLM_MAX_RESPONSE_BYTES)
        watch_responses(self._http)
        # Explicit base URL and vertexai=False: the SDK would otherwise read
        # GOOGLE_GEMINI_BASE_URL / GOOGLE_GENAI_USE_VERTEXAI / GOOGLE_CLOUD_* from the env.
        options = gt.HttpOptions(
            httpx_async_client=self._http, base_url=base_url or _DEFAULT_BASE_URL
        )
        self._sdk = genai.Client(api_key=api_key, vertexai=False, http_options=options)

    def __repr__(self) -> str:  # never show the key
        return f"GeminiClient(model={self.model!r})"

    @property
    def supports_web_search(self) -> bool:
        return True

    async def aclose(self) -> None:
        # The SDK builds its own sync httpx client eagerly and only the SDK closes it.
        self._sdk.close()
        await self._http.aclose()

    async def complete(self, request: LlmRequest) -> LlmResponse:
        self.check_web_search(request)
        contents, config = _params(request)
        responses = start_call()
        try:
            result = await self._sdk.aio.models.generate_content(
                model=self.model, contents=contents, config=config
            )
            response = _to_response(result, self.model)
        except (genai_errors.APIError, httpx.HTTPError, UnsafeUrlError) as exc:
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
        contents, config = _params(request)
        acc = _Accumulator(self.model)
        error: LlmError | None = None
        responses = start_call()
        try:
            chunks = await self._sdk.aio.models.generate_content_stream(
                model=self.model, contents=contents, config=config
            )
            async for chunk in chunks:
                delta = acc.add(chunk)
                if delta:
                    yield TextDelta(text=delta)
            acc.require_final()
            answer = acc.response()
        except (genai_errors.APIError, httpx.HTTPError, UnsafeUrlError) as exc:
            error = _map_error(exc, request)
        except LlmError as exc:  # the answer is too large or unexpected
            error = exc
        except MALFORMED_ANSWER as exc:
            if not responses:
                raise  # nothing received: a bug in building the request
            error = unexpected_answer(PROVIDER, exc)
        if error is not None:
            if error.usage is None:
                error.usage = acc.partial_usage(request.web_search_max_uses)
            # The SDK's nested generators can keep the answer open (in a reference cycle), so
            # close the responses of this stream ourselves.
            for response in responses:
                await response.aclose()
            # Raised outside the except block so the SDK error (its request carries the API key
            # header) is neither __cause__ nor __context__ of the mapped error.
            raise error
        yield Completed(response=finalize_response(answer, request))

    async def check_connection(self) -> None:
        request = LlmRequest(
            system="Reply with ok.",
            messages=[Message(role="user", content="ping")],
            max_tokens=16,
        )
        await self.complete(request)


def _params(request: LlmRequest) -> tuple[list[gt.ContentUnion], gt.GenerateContentConfig]:
    config: dict[str, Any] = {
        "system_instruction": request.system,
        "max_output_tokens": request.max_tokens,
        "automatic_function_calling": {"disable": True},
    }
    if request.tools:
        config["tools"] = [
            gt.Tool(
                function_declarations=[
                    gt.FunctionDeclaration(
                        name=t.name,
                        description=t.description,
                        parameters_json_schema=t.input_schema,
                    )
                    for t in request.tools
                ]
            )
        ]
    if request.web_search:
        # Google Search grounding; it has no max-uses setting, so ``web_search_max_uses``
        # is ignored here. It cannot filter domains either: ``web_search_allowed_domains`` is
        # not sent and the response reports ``web_search_filter_applied=False``.
        config["tools"] = [gt.Tool(google_search=gt.GoogleSearch())]
    if request.response_schema is not None:
        config["response_mime_type"] = "application/json"
        config["response_json_schema"] = request.response_schema.model_json_schema()
    # A result takes its name from the latest call with its id before it (ids may repeat in old
    # stored chats), so names are collected while walking the history in order.
    names: dict[str, str] = {}
    contents: list[gt.ContentUnion] = []
    for m in request.messages:
        if not isinstance(m.content, str):
            for p in m.content:
                if isinstance(p, ToolUsePart):
                    names[p.id] = p.name
        contents.append(_content(m, names))
    return contents, gt.GenerateContentConfig(**config)


def _content(message: Message, names: dict[str, str]) -> gt.Content:
    role = "model" if message.role == "assistant" else "user"
    if isinstance(message.content, str):
        return gt.Content(role=role, parts=[gt.Part(text=message.content)])
    signatures = {
        p.data["tool_use_id"]: p.data["thought_signature"]
        for p in message.content
        if isinstance(p, OpaquePart) and p.provider == PROVIDER and "tool_use_id" in p.data
    }
    parts: list[gt.Part] = []
    for part in message.content:
        if isinstance(part, TextPart):
            parts.append(gt.Part(text=part.text))
        elif isinstance(part, DocumentPart):
            parts.append(gt.Part(inline_data=gt.Blob(mime_type=part.media_type, data=part.data)))
        elif isinstance(part, ImagePart):
            parts.append(gt.Part(inline_data=gt.Blob(mime_type=part.media_type, data=part.data)))
        elif isinstance(part, ToolUsePart):
            signature = _decode(signatures.get(part.id))
            parts.append(
                gt.Part(
                    function_call=gt.FunctionCall(id=part.id, name=part.name, args=part.input),
                    thought_signature=signature,
                )
            )
        elif isinstance(part, ToolResultPart):
            key = "error" if part.is_error else "output"
            parts.append(
                gt.Part(
                    function_response=gt.FunctionResponse(
                        id=part.tool_use_id,
                        name=names.get(part.tool_use_id, "tool"),
                        response={key: part.content},
                    )
                )
            )
    return gt.Content(role=role, parts=parts)


def _decode(value: Any) -> bytes | None:
    if not isinstance(value, str):
        return None
    try:
        return base64.b64decode(value, validate=True)
    except binascii.Error, ValueError:
        return None


def _usage(meta: Any) -> Usage:
    """``input_tokens`` excludes cached tokens (the Anthropic meaning); Gemini's
    ``promptTokenCount`` includes them. Thinking tokens are billed as output."""
    if meta is None:
        return Usage()
    cached = meta.cached_content_token_count or 0
    return Usage(
        input_tokens=max((meta.prompt_token_count or 0) - cached, 0),
        output_tokens=(meta.candidates_token_count or 0) + (meta.thoughts_token_count or 0),
        cache_read_tokens=cached,
    )


class _Accumulator:
    """Collects streamed chunks into one response."""

    def __init__(self, model: str) -> None:
        self.model = model
        self.content: list[ContentPart] = []
        self.finish: str | None = None
        self.blocked = False
        self.usage: Any = None
        self.has_calls = False
        self.texts: list[str] = []  # the running text part, joined once
        self.citations: list[Citation] = []
        self.queries: set[str] = set()
        self.budget = AnswerBudget()

    def add(self, result: Any) -> str:
        self.model = result.model_version or self.model
        if result.usage_metadata is not None:
            self.usage = result.usage_metadata
        if result.prompt_feedback is not None and result.prompt_feedback.block_reason:
            self.blocked = True
        deltas: list[str] = []
        for candidate in result.candidates or []:
            if candidate.finish_reason:
                self.finish = candidate.finish_reason.value
            self._grounding(candidate.grounding_metadata)
            parts = (candidate.content.parts if candidate.content else None) or []
            for part in parts:
                if part.thought:
                    continue
                if part.function_call is not None:
                    self._call(part)
                elif part.text:
                    deltas.append(part.text)
                    self._text(part.text)
        return "".join(deltas)

    def _grounding(self, meta: Any) -> None:
        if meta is None:
            return
        for chunk in meta.grounding_chunks or []:
            if chunk.web is not None:
                known = len(self.citations)
                add_citation(self.citations, chunk.web.uri, chunk.web.title or chunk.web.domain)
                for new in self.citations[known:]:
                    self.budget.add(new.url + new.title, is_object=True)
        for query in meta.web_search_queries or []:
            if query and query not in self.queries:
                self.budget.add(query, is_object=True)
                self.queries.add(query)

    def _text(self, text: str) -> None:
        self.budget.add(text)
        self.texts.append(text)

    def _end_text(self) -> None:
        if self.texts:
            self.content.append(TextPart(text="".join(self.texts)))
            self.texts = []

    def _call(self, part: Any) -> None:
        self.budget.add_model(part)
        call = part.function_call
        self._end_text()
        self.has_calls = True
        call_id = call.id or f"call_{uuid.uuid4().hex[:24]}"
        self.content.append(ToolUsePart(id=call_id, name=call.name, input=dict(call.args or {})))
        if part.thought_signature:
            signature = base64.b64encode(part.thought_signature).decode()
            self.content.append(
                OpaquePart(
                    provider=PROVIDER,
                    data={"tool_use_id": call_id, "thought_signature": signature},
                )
            )

    def partial_usage(self, max_searches: int | None) -> Usage | None:
        """What the stream reported before it failed; a malformed count means no usage."""
        if self.usage is None:
            return None
        searches = len(self.queries)
        if max_searches is not None:
            searches = min(searches, max_searches)
        try:
            return _usage(self.usage).model_copy(update={"web_searches": searches})
        except MALFORMED_ANSWER:
            return None

    def require_final(self) -> None:
        """A stream that ended without a finish reason or block was empty or cut off."""
        if self.finish is None and not self.blocked:
            raise LlmProviderError(UNEXPECTED_ANSWER)

    def response(self) -> LlmResponse:
        self._end_text()
        return LlmResponse(
            content=self.content,
            stop_reason=self._stop_reason(),
            usage=_usage(self.usage).model_copy(update={"web_searches": len(self.queries)}),
            model=self.model,
            citations=self.citations,
        )

    def _stop_reason(self) -> StopReason:
        if self.blocked or self.finish in _REFUSAL_FINISH:
            return "refusal"
        if self.finish == "MAX_TOKENS":
            return "max_tokens"
        if self.has_calls:
            return "tool_use"
        if self.finish == "STOP":
            return "end_turn"
        return "other"


def _to_response(result: Any, model: str) -> LlmResponse:
    acc = _Accumulator(model)
    acc.add(result)
    return acc.response()


def _map_error(exc: Exception, request: LlmRequest) -> LlmError:
    """Translate SDK errors. Messages are generic: nothing from the request is echoed."""
    if isinstance(exc, UnsafeUrlError):
        return LlmConnectionError("The AI provider URL is not allowed.")
    if isinstance(exc, httpx.TimeoutException):
        return LlmConnectionError("The AI provider timed out.")
    if isinstance(exc, httpx.HTTPError):
        return LlmConnectionError("Could not connect to the AI provider.")
    if isinstance(exc, genai_errors.APIError):
        status = exc.code
        detail = str(exc).lower()
        if rejects_image_input(request, status, detail):
            return LlmUnsupportedInputError("The AI model cannot read image input.")
        # Gemini answers a bad key with 400 INVALID_ARGUMENT, not 401.
        if status in (401, 403) or "api_key_invalid" in detail or "api key not valid" in detail:
            return LlmAuthError("The AI provider rejected the API key.")
        if status == 402 or (status == 429 and ("billing" in detail or "current quota" in detail)):
            return LlmQuotaError("The AI account is out of credit.")
        if status == 429:
            return LlmRateLimitError("The AI provider rate limit was reached.")
        if status >= 500:
            return LlmProviderError(f"The AI provider failed (HTTP {status}).")
        return LlmRequestError(f"The AI provider rejected the request (HTTP {status}).")
    return LlmProviderError("Unexpected AI provider error.")
