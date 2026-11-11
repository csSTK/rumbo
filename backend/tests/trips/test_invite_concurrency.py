"""Concurrent invites of the same email: both upsert the one pending invite (never a 500 or 409)."""

import asyncio
import uuid
from collections.abc import AsyncIterator
from typing import Any

import pytest
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.auth.models import User
from rumbo.config import Settings
from rumbo.trips import invites
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Trip, TripInvite, TripMember


@pytest.fixture
async def owned_trip(
    database_url: str,
) -> AsyncIterator[tuple[async_sessionmaker[AsyncSession], uuid.UUID, uuid.UUID, str]]:
    engine = create_async_engine(database_url, poolclass=NullPool)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    owner, trip_id = uuid.uuid4(), uuid.uuid4()
    email = f"invitee-{uuid.uuid4()}@example.com"
    async with maker() as s:
        s.add_all([User(id=owner, email=f"{owner}@example.com"), User(email=email)])
        await s.flush()
        s.add(Trip(id=trip_id, title="T", travel_style="road_trip"))
        await s.flush()
        s.add(TripMember(trip_id=trip_id, user_id=owner, role="owner"))
        await s.commit()
    try:
        yield maker, trip_id, owner, email
    finally:
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id == trip_id))
            await s.execute(delete(User).where(User.email.in_([email, f"{owner}@example.com"])))
            await s.commit()
        await engine.dispose()


async def _access(s: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> TripAccess:
    trip = await s.get(Trip, trip_id)
    user = await s.get(User, user_id)
    assert trip is not None and user is not None
    return TripAccess(trip=trip, user=user, role="owner")


async def test_concurrent_duplicate_invites_upsert_the_same_pending_invite(
    owned_trip: Any, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("RUMBO_SECRET_KEY", "test-secret")
    maker, trip_id, owner, email = owned_trip
    # Hold both calls after the "already a member?" check, so both try to insert.
    barrier = asyncio.Barrier(2)
    real_get = AsyncSession.get

    async def get_then_wait(self: AsyncSession, entity: Any, ident: Any, **kw: Any) -> Any:
        row = await real_get(self, entity, ident, **kw)
        if entity is TripMember:
            await barrier.wait()
        return row

    monkeypatch.setattr(AsyncSession, "get", get_then_wait)
    settings = Settings(_env_file=None)
    async with maker() as sa, maker() as sb:
        acc_a, acc_b = await _access(sa, trip_id, owner), await _access(sb, trip_id, owner)
        results = await asyncio.gather(
            invites.invite_member(sa, settings, acc_a, email, "editor"),
            invites.invite_member(sb, settings, acc_b, email, "editor"),
            return_exceptions=True,
        )
    # Both callers get the same pending invite back (ON CONFLICT on the pending index).
    assert all(not isinstance(r, BaseException) for r in results), results
    first, second = (r for r in results)
    assert first.id == second.id
    assert first.email == second.email == email and first.role == second.role == "editor"
    async with maker() as s:
        members = (await s.scalars(select(TripMember).where(TripMember.trip_id == trip_id))).all()
        pending = (await s.scalars(select(TripInvite).where(TripInvite.trip_id == trip_id))).all()
    assert len(members) == 1  # inviting never creates a membership
    assert len(pending) == 1
    assert pending[0].id == first.id
