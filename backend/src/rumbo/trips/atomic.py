"""Proxies that let several itinerary-service calls form ONE transaction.

The itinerary services commit and route legs themselves. Callers that need all-or-nothing
writes (planner apply, assistant apply, poll close, share-link copy) pass an `AtomicSession`
so every `commit()` only flushes, and a `DeferRouting` so leg routing runs after the caller's
own commit. Temporary: replaced by explicit parameters on the services (rumbo-zmi.38).
"""

from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.routing import RoutingNotConfiguredError


class AtomicSession:
    """Session proxy for the itinerary services: `commit()` only flushes, so several service
    calls form ONE transaction that the caller commits (or rolls back)."""

    def __init__(self, db: AsyncSession) -> None:
        self._db = db

    async def commit(self) -> None:
        await self._db.flush()

    def __getattr__(self, name: str) -> Any:
        return getattr(self._db, name)


class DeferRouting:
    """Leg routing runs after the commit, not inside the transaction."""

    async def route(self, *args: Any, **kwargs: Any) -> Any:
        raise RoutingNotConfiguredError("deferred")
