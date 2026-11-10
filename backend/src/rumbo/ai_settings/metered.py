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
    LlmRequest,
    LlmResponse,
    LlmStream,
    StreamEvent,
    Usage,
)

logger = logging.getLogger(__name__)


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
        )

    async def complete(self, request: LlmRequest) -> LlmResponse:
        self.calls += 1
        try:
            response = await self._inner.complete(request)
        except LlmAuthError:
            self.auth_failed = True
            raise
        self._add(response.usage)
        return response

    def stream(self, request: LlmRequest) -> LlmStream:
        return self._stream(request)

    async def _stream(self, request: LlmRequest) -> AsyncIterator[StreamEvent]:
        self.calls += 1
        try:
            async for event in self._inner.stream(request):
                if isinstance(event, Completed):
                    self._add(event.response.usage)
                yield event
        except LlmAuthError:
            self.auth_failed = True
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
    """Yield the user's client. Entering commits the caller's session (reservation, usage row).

    Pass ``check_limit=False`` when the caller already checked the limit (chat, until
    rumbo-11y.37), or ``reservation=`` (from ``service.reserve_usage``) to settle a reservation
    made earlier, e.g. in the request handler of a background run.

    Accepted orphan cases: if the process dies after the reservation is made, or ``finish_usage``
    / ``release_usage`` fails (logged and swallowed), the empty reservation row stays and counts
    as one call against the daily limit."""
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
