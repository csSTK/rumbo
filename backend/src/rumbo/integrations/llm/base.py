"""The ``LlmClient`` contract every provider adapter implements."""

from __future__ import annotations

import abc
import logging
from typing import Self
from urllib.parse import urlsplit

from pydantic import BaseModel, ValidationError

from rumbo.integrations.llm.types import (
    Citation,
    ImagePart,
    LlmAuthError,
    LlmOutputError,
    LlmRefusalError,
    LlmRequest,
    LlmRequestError,
    LlmResponse,
    LlmStream,
    LlmTruncatedError,
    LlmWebSearchUnsupportedError,
    Usage,
)

_IMAGE_REJECTION_WORDS = ("image", "vision", "multimodal", "multi-modal")


def has_image(request: LlmRequest) -> bool:
    return any(
        isinstance(part, ImagePart)
        for message in request.messages
        if not isinstance(message.content, str)
        for part in message.content
    )


def rejects_image_input(request: LlmRequest, status: int, detail: str) -> bool:
    """True for a provider 400/422 on a request with an image whose error is about image input.

    ``detail`` is only inspected, never copied into an error message.
    """
    if status not in (400, 422) or not has_image(request):
        return False
    text = detail.lower()
    return any(word in text for word in _IMAGE_REJECTION_WORDS)


def require_api_key(api_key: str) -> str:
    """Return the stripped key, or raise before any SDK client exists.

    An empty key would make the SDKs fall back to the server's own env keys
    (GOOGLE_API_KEY, ANTHROPIC_API_KEY, ...) and bill/act as the server. Every adapter
    passes the key explicitly, so the env is never read.
    """
    key = api_key.strip() if isinstance(api_key, str) else ""
    if not key:
        raise LlmAuthError("An API key is required")
    return key


# Cap for a non-streamed model answer (decoded). Real ones are far below 1 MB; a hostile JSON
# body like ``[{},{},...]`` costs about 27 times its size in memory (4 MiB: about 110 MB).
LLM_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_CITATIONS = 200


class LlmClient(abc.ABC):
    """Provider-neutral client.

    * ``complete``: one request, full response; tool calls come back as ``ToolUsePart``
      (our code runs the loop). With ``request.response_schema`` the output is JSON-schema
      constrained and validated; ``stop_reason`` is checked before content is read.
    * ``stream``: same request, ``TextDelta`` events then one ``Completed``.
    * ``check_connection``: one cheap request; raises an ``LlmError`` subclass on failure.
    """

    provider: str

    @property
    def supports_web_search(self) -> bool:
        """True when ``LlmRequest.web_search`` works with this client (provider + endpoint)."""
        return False

    def check_web_search(self, request: LlmRequest) -> None:
        """Reject a web-search request this client cannot serve, before any HTTP request."""
        if not request.web_search:
            if request.web_search_allowed_domains:
                raise LlmRequestError("Allowed domains need web search.")
            return
        if not self.supports_web_search:
            raise LlmWebSearchUnsupportedError("This AI provider has no web search.")
        if request.tools:
            raise LlmRequestError("Web search cannot be combined with tools.")

    @abc.abstractmethod
    async def complete(self, request: LlmRequest) -> LlmResponse:
        """Run one request and return the full response.

        Any ``max_tokens`` is accepted: adapters whose SDK refuses large non-streaming
        requests (Anthropic, above ~16k) stream internally and still return one response.
        Failures are raised as ``LlmError`` subclasses, never as raw SDK exceptions.
        """
        ...

    @abc.abstractmethod
    def stream(self, request: LlmRequest) -> LlmStream: ...

    @abc.abstractmethod
    async def check_connection(self) -> None: ...

    @abc.abstractmethod
    async def aclose(self) -> None: ...

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()


def add_citation(citations: list[Citation], url: object, title: object) -> None:
    """Append a citation when ``url`` is an https URL without userinfo not yet listed (adapters
    call this with provider citation metadata only)."""
    if not isinstance(url, str) or not url.startswith("https://") or len(url) < 9:
        return
    try:
        parts = urlsplit(url)
        parts.port  # noqa: B018 - raises ValueError on a bad port
    except ValueError:
        return
    if "@" in parts.netloc:  # userinfo: https://booking.com@evil.example/ looks like booking.com
        return
    # A real search cites a few dozen pages; the cap also keeps the duplicate check cheap.
    if len(citations) >= MAX_CITATIONS or any(c.url == url for c in citations):
        return
    label = title.strip() if isinstance(title, str) else ""
    citations.append(Citation(url=url, title=label or url))


def finalize_response(response: LlmResponse, request: LlmRequest) -> LlmResponse:
    """Check ``stop_reason`` first, then validate structured output. Shared by adapters."""
    schema = request.response_schema
    if schema is None:
        return response
    if response.stop_reason == "refusal":
        raise LlmRefusalError("The model refused the request.", usage=response.usage)
    if response.stop_reason == "max_tokens":
        raise LlmTruncatedError(
            "The output hit max_tokens before it was complete.", usage=response.usage
        )
    if response.tool_calls:
        return response  # mid tool loop: no final JSON yet
    return response.model_copy(update={"parsed": _validate(schema, response.text, response.usage)})


def _validate(schema: type[BaseModel], text: str, usage: Usage | None = None) -> BaseModel:
    try:
        return schema.model_validate_json(text)
    except ValidationError:
        # Never include the input: it is model output and may echo user data.
        raise LlmOutputError(
            "The model output did not match the expected schema.", usage=usage
        ) from None


class _RedactRequestOptions(logging.Filter):
    """The OpenAI and Anthropic SDKs log the whole request body at DEBUG ("Request options"),
    which would put base64 image/PDF bytes and prompts into the logs."""

    def filter(self, record: logging.LogRecord) -> bool:
        if record.getMessage().startswith("Request options"):
            record.msg = "Request options: <redacted>"
            record.args = None
        return True


def redact_sdk_request_logs(logger_name: str) -> None:
    """Attach the redaction filter to an SDK's ``_base_client`` logger (idempotent)."""
    sdk_logger = logging.getLogger(logger_name)
    if not any(isinstance(f, _RedactRequestOptions) for f in sdk_logger.filters):
        sdk_logger.addFilter(_RedactRequestOptions())
