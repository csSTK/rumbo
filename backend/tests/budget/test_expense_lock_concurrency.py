"""Expense, split and settlement writers take the trip row lock first, so a concurrent member
removal cannot slip between the membership check and the insert (rumbo-11y.154)."""

import asyncio
import uuid
from collections.abc import AsyncIterator
from datetime import date
from typing import Any

import pytest
from fastapi import HTTPException
from sqlalchemy import delete, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.auth.models import User
from rumbo.budget import service
from rumbo.budget.models import Expense, ExpenseShare, Settlement
from rumbo.budget.schemas import ExpenseCreate, ExpenseUpdate, SettlementCreate, ShareIn
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_service import _lock_trip
from rumbo.trips.models import Trip, TripMember


@pytest.fixture
async def world(
    database_url: str,
) -> AsyncIterator[tuple[async_sessionmaker[AsyncSession], uuid.UUID, uuid.UUID, uuid.UUID]]:
    engine = create_async_engine(database_url, poolclass=NullPool)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    owner, member, trip_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    async with maker() as s:
        s.add_all(
            [
                User(id=owner, email=f"{owner}@example.com"),
                User(id=member, email=f"{member}@example.com"),
            ]
        )
        await s.flush()
        s.add(Trip(id=trip_id, title="T", travel_style="road_trip"))
        await s.flush()
        s.add_all(
            [
                TripMember(trip_id=trip_id, user_id=owner, role="owner"),
                TripMember(trip_id=trip_id, user_id=member, role="editor"),
            ]
        )
        await s.commit()
    try:
        yield maker, trip_id, owner, member
    finally:
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id == trip_id))
            await s.execute(delete(User).where(User.id.in_([owner, member])))
            await s.commit()
        await engine.dispose()


async def _access(s: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> TripAccess:
    trip = await s.get(Trip, trip_id)
    user = await s.get(User, user_id)
    assert trip is not None and user is not None
    return TripAccess(trip=trip, user=user, role="owner")


async def _wait_until_blocked(sa: AsyncSession, writer: "asyncio.Task[Any]") -> None:
    """Poll pg_stat_activity until a backend waits on a lock (the writer), bounded."""
    try:
        async with asyncio.timeout(10):
            while not writer.done():
                waiting = await sa.scalar(
                    text(
                        "SELECT count(*) FROM pg_stat_activity "
                        "WHERE wait_event_type = 'Lock' AND datname = current_database()"
                    )
                )
                if waiting:
                    return
                await asyncio.sleep(0.02)
    except TimeoutError:
        pass
    writer.cancel()
    raise AssertionError("the writer did not block on the trip lock")


async def _remove_member_under_lock(sa: AsyncSession, member: uuid.UUID) -> None:
    await sa.execute(delete(TripMember).where(TripMember.user_id == member))
    await sa.commit()


def _split_body(member: uuid.UUID, owner: uuid.UUID) -> ExpenseCreate:
    return ExpenseCreate(
        category="food",
        amount_minor=1000,
        currency="EUR",
        spent_on=date(2026, 6, 1),
        split_method="equal",
        shares=[ShareIn(user_id=owner), ShareIn(user_id=member)],
    )


async def test_create_expense_waits_for_member_removal(world: Any) -> None:
    maker, trip_id, owner, member = world
    async with maker() as sa, maker() as sb:
        await _lock_trip(sa, trip_id)
        acc = await _access(sb, trip_id, owner)
        writer = asyncio.create_task(service.create_expense(sb, acc, _split_body(member, owner)))
        await _wait_until_blocked(sa, writer)
        await _remove_member_under_lock(sa, member)
        with pytest.raises(HTTPException) as err:
            await writer
        assert err.value.status_code == 422
    async with maker() as s:
        assert (await s.scalars(select(ExpenseShare))).all() == []
        assert (await s.scalars(select(Expense).where(Expense.trip_id == trip_id))).all() == []


async def test_update_expense_split_waits_for_member_removal(world: Any) -> None:
    maker, trip_id, owner, member = world
    async with maker() as s:
        acc0 = await _access(s, trip_id, owner)
        body = ExpenseCreate(
            category="food", amount_minor=1000, currency="EUR", spent_on=date(2026, 6, 1)
        )
        created = await service.create_expense(s, acc0, body)
    async with maker() as sa, maker() as sb:
        await _lock_trip(sa, trip_id)
        acc = await _access(sb, trip_id, owner)
        writer = asyncio.create_task(
            service.update_expense(
                sb,
                acc,
                created.id,
                ExpenseUpdate(
                    split_method="equal", shares=[ShareIn(user_id=owner), ShareIn(user_id=member)]
                ),
            )
        )
        await _wait_until_blocked(sa, writer)
        await _remove_member_under_lock(sa, member)
        with pytest.raises(HTTPException) as err:
            await writer
        assert err.value.status_code == 422
    async with maker() as s:
        assert (await s.scalars(select(ExpenseShare))).all() == []


async def test_create_settlement_waits_for_member_removal(world: Any) -> None:
    maker, trip_id, owner, member = world
    async with maker() as sa, maker() as sb:
        await _lock_trip(sa, trip_id)
        acc = await _access(sb, trip_id, owner)
        writer = asyncio.create_task(
            service.create_settlement(
                sb,
                acc,
                SettlementCreate(
                    from_user_id=member,
                    to_user_id=owner,
                    amount_minor=100,
                    settled_on=date(2026, 6, 1),
                ),
            )
        )
        await _wait_until_blocked(sa, writer)
        await _remove_member_under_lock(sa, member)
        with pytest.raises(HTTPException) as err:
            await writer
        assert err.value.status_code == 422
    async with maker() as s:
        assert (await s.scalars(select(Settlement))).all() == []
