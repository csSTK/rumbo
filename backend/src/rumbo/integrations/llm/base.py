"""The ``LlmClient`` contract every provider adapter implements."""

from __future__ import annotations

import abc
from typing import Self

from pydantic import BaseModel, ValidationError

from rumbo.integrations.llm.types import (
    LlmAuthError,
    LlmOutputError,
    LlmRefusalError,
    LlmRequest,
    LlmResponse,
    LlmStream,
    LlmTruncatedError,
)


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


class LlmClient(abc.ABC):
    """Provider-neutral client.

    * ``complete``: one request, full response; tool calls come back as ``ToolUsePart``
      (our code runs the loop). With ``request.response_schema`` the output is JSON-schema
      constrained and validated; ``stop_reason`` is checked before content is read.
    * ``stream``: same request, ``TextDelta`` events then one ``Completed``.
    * ``check_connection``: one cheap request; raises an ``LlmError`` subclass on failure.
    """

    provider: str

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


def finalize_response(response: LlmResponse, request: LlmRequest) -> LlmResponse:
    """Check ``stop_reason`` first, then validate structured output. Shared by adapters."""
    schema = request.response_schema
    if schema is None:
        return response
    if response.stop_reason == "refusal":
        raise LlmRefusalError("The model refused the request.")
    if response.stop_reason == "max_tokens":
        raise LlmTruncatedError("The output hit max_tokens before it was complete.")
    if response.tool_calls:
        return response  # mid tool loop: no final JSON yet
    return response.model_copy(update={"parsed": _validate(schema, response.text)})


def _validate(schema: type[BaseModel], text: str) -> BaseModel:
    try:
        return schema.model_validate_json(text)
    except ValidationError:
        # Never include the input: it is model output and may echo user data.
        raise LlmOutputError("The model output did not match the expected schema.") from None
