"""Concurrent owner demotions must never leave a trip without an owner."""

import asyncio
import uuid
from collections.abc import AsyncIterator
from typing import Any

import pytest
from fastapi import HTTPException
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.auth.models import User
from rumbo.checklist import service as checklist_service
from rumbo.checklist.models import ChecklistItem
from rumbo.checklist.schemas import ChecklistItemCreate
from rumbo.trips import service
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Trip, TripMember


@pytest.fixture
async def two_owners(
    database_url: str,
) -> AsyncIterator[tuple[async_sessionmaker[AsyncSession], uuid.UUID, uuid.UUID, uuid.UUID]]:
    engine = create_async_engine(database_url, poolclass=NullPool)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    a, b, trip_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    async with maker() as s:
        s.add_all([User(id=a, email=f"{a}@example.com"), User(id=b, email=f"{b}@example.com")])
        await s.flush()
        s.add(Trip(id=trip_id, title="T", travel_style="road_trip"))
        await s.flush()
        s.add_all(
            [
                TripMember(trip_id=trip_id, user_id=a, role="owner"),
                TripMember(trip_id=trip_id, user_id=b, role="owner"),
            ]
        )
        await s.commit()
    try:
        yield maker, trip_id, a, b
    finally:
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id == trip_id))
            await s.execute(delete(User).where(User.id.in_([a, b])))
            await s.commit()
        await engine.dispose()


async def _access(s: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> TripAccess:
    trip = await s.get(Trip, trip_id)
    user = await s.get(User, user_id)
    assert trip is not None and user is not None
    return TripAccess(trip=trip, user=user, role="owner")


async def test_two_owners_demoting_each_other_leave_one_owner(two_owners: Any) -> None:
    maker, trip_id, a, b = two_owners
    async with maker() as sa, maker() as sb:
        acc_a, acc_b = await _access(sa, trip_id, a), await _access(sb, trip_id, b)
        # Both sessions have already loaded the member rows (stale view).
        await sa.get(TripMember, (trip_id, b))
        await sb.get(TripMember, (trip_id, a))
        results = await asyncio.gather(
            service.change_role(sa, acc_a, b, "editor"),
            service.change_role(sb, acc_b, a, "editor"),
            return_exceptions=True,
        )
    errors = [r for r in results if isinstance(r, HTTPException)]
    assert len(errors) == 1 and errors[0].status_code == 409
    async with maker() as s:
        owners = (
            await s.scalars(
                select(TripMember).where(TripMember.trip_id == trip_id, TripMember.role == "owner")
            )
        ).all()
    assert len(owners) == 1


async def test_two_owners_leaving_concurrently_leave_one_owner(two_owners: Any) -> None:
    maker, trip_id, a, b = two_owners
    async with maker() as sa, maker() as sb:
        acc_a, acc_b = await _access(sa, trip_id, a), await _access(sb, trip_id, b)
        results = await asyncio.gather(
            service.remove_member(sa, acc_a, a),
            service.remove_member(sb, acc_b, b),
            return_exceptions=True,
        )
    errors = [r for r in results if isinstance(r, HTTPException)]
    assert len(errors) == 1 and errors[0].status_code == 409
    async with maker() as s:
        n = len((await s.scalars(select(TripMember).where(TripMember.trip_id == trip_id))).all())
    assert n == 1


async def test_removal_waits_for_concurrent_checklist_assignment(two_owners: Any) -> None:
    maker, trip_id, a, b = two_owners
    m = uuid.uuid4()
    async with maker() as s:
        s.add(User(id=m, email=f"{m}@example.com"))
        await s.flush()
        s.add(TripMember(trip_id=trip_id, user_id=m, role="editor"))
        await s.commit()
    try:
        async with maker() as sa, maker() as sb:
            acc_a, acc_b = await _access(sa, trip_id, a), await _access(sb, trip_id, a)
            # The writer holds the trip lock with an uncommitted assignment to m.
            await checklist_service.create_item(
                sa, acc_a, ChecklistItemCreate(title="Tent", assignee_user_id=m), commit=False
            )
            removal = asyncio.create_task(service.remove_member(sb, acc_b, m))
            await asyncio.sleep(0.5)
            await sa.commit()
            await removal  # must not raise IntegrityError (500)
        async with maker() as s:
            item = (
                await s.scalars(select(ChecklistItem).where(ChecklistItem.trip_id == trip_id))
            ).one()
            assert item.assignee_user_id is None
            assert await s.get(TripMember, (trip_id, m)) is None
    finally:
        async with maker() as s:
            await s.execute(delete(User).where(User.id == m))
            await s.commit()
