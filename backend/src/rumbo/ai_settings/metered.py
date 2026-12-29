"""One wrapper for every AI call path: daily limit, usage record, key invalidation, close.

Features use ``async with metered_client(...) as client`` instead of ``AiAccess.client()``:

- the daily limit of the feature is checked and one call reserved atomically before the first
  call (``check_limit``, advisory lock); the reservation row is settled with the usage afterwards;
- all calls through ``client`` add up into ONE usage row, written in ``finally`` (also when the
  run fails, so failed runs count against the limit too);
- a provider 401 (``LlmAuthError``) marks the config ``invalid`` (rumbo-11y.11);
- the client is always closed.
"""

import logging
import time
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import anyio
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import service
from rumbo.ai_settings.deps import AiAccess
from rumbo.config import Settings
from rumbo.integrations.llm.base import LlmClient
from rumbo.integrations.llm.types import (
    Completed,
    LlmAuthError,
    LlmError,
    LlmOutputError,
    LlmRefusalError,
    LlmRequest,
    LlmResponse,
    LlmStream,
    LlmTruncatedError,
    StreamEvent,
    Usage,
)

logger = logging.getLogger(__name__)

# Errors raised after the provider answered and billed the call.
_ANSWERED_ERRORS = (LlmRefusalError, LlmTruncatedError, LlmOutputError)


class MeteredClient(LlmClient):
    """Delegates to the real client and sums the usage of every call."""

    def __init__(self, inner: LlmClient) -> None:
        self._inner = inner
        self.provider = inner.provider
        self.usage = Usage()
        self.calls = 0
        self.auth_failed = False

    def _add(self, usage: Usage) -> None:
        self.usage = Usage(
            input_tokens=self.usage.input_tokens + usage.input_tokens,
            output_tokens=self.usage.output_tokens + usage.output_tokens,
            cache_read_tokens=self.usage.cache_read_tokens + usage.cache_read_tokens,
            cache_write_tokens=self.usage.cache_write_tokens + usage.cache_write_tokens,
            web_searches=self.usage.web_searches + usage.web_searches,
        )

    def _on_error(self, exc: LlmError, request: LlmRequest) -> None:
        """Count what a failed call still billed: an error carries the usage the provider had
        already reported (the whole answer for refusal, truncation or invalid output; the partial
        counts of a stream that broke off). Without a count only an answered web-search request
        is assumed to have used its whole search budget. Rejected requests and connection or
        rate-limit errors that received nothing add nothing."""
        if isinstance(exc, LlmAuthError):
            self.auth_failed = True
        elif exc.usage is not None:
            self._add(exc.usage)
        elif isinstance(exc, _ANSWERED_ERRORS) and request.web_search:
            self._add(Usage(web_searches=request.web_search_max_uses or 1))

    @property
    def supports_web_search(self) -> bool:
        return self._inner.supports_web_search

    async def complete(self, request: LlmRequest) -> LlmResponse:
        self.calls += 1
        try:
            response = await self._inner.complete(request)
        except LlmError as exc:
            self._on_error(exc, request)
            raise
        self._add(response.usage)
        return response

    def stream(self, request: LlmRequest) -> LlmStream:
        return self._stream(request)

    async def _stream(self, request: LlmRequest) -> AsyncIterator[StreamEvent]:
        self.calls += 1
        completed = False
        try:
            async for event in self._inner.stream(request):
                if isinstance(event, Completed):
                    completed = True
                    self._add(event.response.usage)
                yield event
        except LlmError as exc:
            if not completed:  # a Completed event already carried this call's usage
                self._on_error(exc, request)
            raise

    async def check_connection(self) -> None:
        await self._inner.check_connection()

    async def aclose(self) -> None:
        await self._inner.aclose()


@asynccontextmanager
async def metered_client(
    db: AsyncSession,
    access: AiAccess,
    feature: str,
    settings: Settings,
    *,
    check_limit: bool = True,
    reservation: uuid.UUID | None = None,
) -> AsyncIterator[MeteredClient]:
    """Yield the user's client and settle the usage of the calls made through it.

    Two modes:

    - Default (``check_limit=True``, no ``reservation``): entering checks the feature's daily
      limit and reserves one call atomically (``service.reserve_usage``, which commits the
      caller's session). Used by one-shot calls made inside a request (extraction, hints,
      feasibility text, fix).
    - ``check_limit=False`` with ``reservation=<id>``: the caller reserved the call earlier
      (``service.reserve_usage``) and this context only settles that reservation. Entering
      checks nothing and commits nothing. Callers: chat (``assistant/router.py``, reserved before
      the stream starts) and planner drafts/reflows (``planner/router.py`` reserves in the
      request, ``planner/draft.py:run_draft`` settles it in the background run).
      ``reservation`` together with ``check_limit=True`` raises ``ValueError``: it would make a
      second reservation and orphan the passed one.
      ``check_limit=False`` without a reservation records usage on exit without any limit check
      (no caller does this today).

    Settling on exit, in both modes, always shielded so a dropped stream still settles: if at
    least one provider call was made, the summed usage goes to the reservation
    (``finish_usage``), or to a new usage row when there is no reservation (``record_usage``).
    If no call was made, the reservation is released (``release_usage``). A provider 401 marks
    the config ``invalid``. If building the client fails after a reservation was made, the
    reservation is released before the error is re-raised.

    Accepted orphan cases: if the process dies after a reservation is made but before it is
    settled (for example a planner run whose background task never starts, or a chat process
    that dies before the response's cleanup releases an unstarted reservation), or
    ``finish_usage`` / ``release_usage`` fails (logged and swallowed), the empty reservation row
    stays and counts as one call against the daily limit."""
    if check_limit and reservation is not None:
        raise ValueError(
            "check_limit=True would orphan the passed reservation; pass check_limit=False"
        )
    if check_limit:
        # Atomic check + reserve: concurrent runs cannot overshoot the daily limit.
        reservation = await service.reserve_usage(
            db, access.user_id, feature, access.provider, access.model, settings
        )
    try:
        client = MeteredClient(access.client())
    except BaseException:
        if reservation is not None:  # e.g. key decryption failed: give the slot back
            try:
                with anyio.CancelScope(shield=True):
                    await service.release_usage(db, reservation)
            except Exception as exc:
                logger.error("ai reservation release failed: %s", type(exc).__name__)
        raise
    started = time.monotonic()
    try:
        yield client
    finally:
        try:
            # Shielded: a dropped streaming connection must still record usage and close.
            with anyio.CancelScope(shield=True):
                await client.aclose()
                if client.auth_failed:
                    await service.mark_config_invalid(db, access.user_id, access.provider)
                if client.calls:
                    if reservation is not None:
                        await service.finish_usage(db, reservation, client.usage)
                    else:
                        await service.record_usage(
                            db, access.user_id, feature, access.provider, access.model, client.usage
                        )
                    logger.info(
                        "ai_call feature=%s provider=%s model=%s calls=%d in=%d out=%d "
                        "cache_read=%d ms=%d",
                        feature,
                        access.provider,
                        access.model,
                        client.calls,
                        client.usage.input_tokens,
                        client.usage.output_tokens,
                        client.usage.cache_read_tokens,
                        int((time.monotonic() - started) * 1000),
                    )
                elif reservation is not None:
                    await service.release_usage(db, reservation)
        except Exception as exc:  # never mask the real error
            logger.error("ai usage bookkeeping failed: %s", type(exc).__name__)
