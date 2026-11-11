"""Shared atomic-session / deferred-routing proxies for the itinerary services."""

from typing import Any, cast
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.routing import RoutingNotConfiguredError
from rumbo.trips.atomic import AtomicSession, DeferRouting


async def test_commit_only_flushes() -> None:
    db = AsyncMock()
    atomic = AtomicSession(cast(AsyncSession, db))
    await atomic.commit()
    db.flush.assert_awaited_once()
    db.commit.assert_not_called()


async def test_other_attributes_delegate_to_the_session() -> None:
    db = AsyncMock()
    atomic: Any = AtomicSession(cast(AsyncSession, db))
    await atomic.execute("stmt")
    db.execute.assert_awaited_once_with("stmt")
    await atomic.rollback()
    db.rollback.assert_awaited_once()


async def test_routing_is_deferred() -> None:
    with pytest.raises(RoutingNotConfiguredError):
        await DeferRouting().route("a", b=1)
