import uuid

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.config import get_settings
from rumbo.integrations.daily_cap import shared_cap
from rumbo.pois.service import _PENDING, reroute_pending
from rumbo.trips import legs
from rumbo.trips.models import Trip
from tests.helpers.routing import FakeRouter


def _pending(db: AsyncSession) -> None:
    trip = Trip(title="t", travel_style="road_trip", vehicle_profile="car")
    pair = legs.Pair(None, uuid.uuid4(), (-9.0, 38.0), (-9.1, 38.1), origin_end="start")
    db.info[_PENDING] = [(trip, [pair])]


async def test_reroute_counts_against_the_requesting_users_limit(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("ROUTING_USER_DAILY_LIMIT", "1")
    get_settings.cache_clear()
    try:
        user = uuid.uuid4()
        router = FakeRouter()
        _pending(db_session)
        await reroute_pending(db_session, router, user)
        assert len(router.calls) == 1
        # The user's single slot is spent: the next reroute routes nothing.
        _pending(db_session)
        await reroute_pending(db_session, router, user)
        assert len(router.calls) == 1
        # Another user still gets routed.
        _pending(db_session)
        await reroute_pending(db_session, router, uuid.uuid4())
        assert len(router.calls) == 2
        assert shared_cap(f"ors-route-user:{user}", 1).take() is False
    finally:
        monkeypatch.undo()
        get_settings.cache_clear()
