"""Absence and private-note writers take the trip row lock before checking membership, so a
concurrent member removal cannot slip between the check and the insert (rumbo-11y.164)."""

import asyncio
import uuid
from collections.abc import AsyncIterator
from typing import Any

import pytest
from fastapi import HTTPException
from sqlalchemy import delete, select, text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.auth.models import User
from rumbo.notes import service as notes
from rumbo.notes.models import PrivateNote
from rumbo.trips import absences
from rumbo.trips.access import TripAccess
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Day, DayAbsence, Trip, TripMember


@pytest.fixture
async def world(
    database_url: str,
) -> AsyncIterator[
    tuple[async_sessionmaker[AsyncSession], uuid.UUID, uuid.UUID, uuid.UUID, uuid.UUID]
]:
    engine = create_async_engine(database_url, poolclass=NullPool)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    owner, member, trip_id, day_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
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
                Day(id=day_id, trip_id=trip_id, position=0),
            ]
        )
        await s.commit()
    try:
        yield maker, trip_id, owner, member, day_id
    finally:
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id == trip_id))
            await s.execute(delete(User).where(User.id.in_([owner, member])))
            await s.commit()
        await engine.dispose()


async def _access(s: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> TripAccess:
    trip = await s.get(Trip, trip_id)
    user = await s.get(User, user_id)
    member = await s.get(TripMember, (trip_id, user_id))
    assert trip is not None and user is not None and member is not None
    return TripAccess(trip=trip, user=user, role=member.role)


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


async def _remove_member_under_lock(
    sa: AsyncSession, trip_id: uuid.UUID, member: uuid.UUID
) -> None:
    """What remove_member does while it holds the trip lock, committed after the writer waited."""
    await notes.delete_member_notes(sa, trip_id, member)
    await absences.clear_member(sa, trip_id, member)
    await sa.execute(delete(TripMember).where(TripMember.user_id == member))
    await sa.commit()


async def test_create_absence_waits_for_member_removal(world: Any) -> None:
    maker, trip_id, owner, member, day_id = world
    async with maker() as sa, maker() as sb:
        await lock_trip(sa, trip_id)  # a removal holds the trip lock
        acc = await _access(sb, trip_id, owner)
        writer = asyncio.create_task(absences.create_absence(sb, acc, uuid.uuid4(), day_id, member))
        await _wait_until_blocked(sa, writer)
        await _remove_member_under_lock(sa, trip_id, member)
        with pytest.raises(HTTPException) as err:
            await writer
        assert err.value.status_code == 422
    async with maker() as s:
        assert (await s.scalars(select(DayAbsence))).all() == []


async def test_create_note_waits_for_member_leaving(world: Any) -> None:
    maker, trip_id, owner, member, day_id = world
    async with maker() as sa, maker() as sb:
        acc = await _access(sb, trip_id, member)  # resolved while still a member
        await lock_trip(sa, trip_id)  # the member leaves
        writer = asyncio.create_task(notes.create_note(sb, acc, uuid.uuid4(), "mine", day_id))
        await _wait_until_blocked(sa, writer)
        await _remove_member_under_lock(sa, trip_id, member)
        with pytest.raises(HTTPException) as err:
            await writer
        assert err.value.status_code == 404
    async with maker() as s:
        assert (await s.scalars(select(PrivateNote))).all() == []


async def test_update_note_waits_for_member_leaving(world: Any) -> None:
    maker, trip_id, owner, member, day_id = world
    async with maker() as s:
        note = await notes.create_note(
            s, await _access(s, trip_id, member), uuid.uuid4(), "first", day_id
        )
    async with maker() as sa, maker() as sb:
        acc = await _access(sb, trip_id, member)
        await lock_trip(sa, trip_id)
        writer = asyncio.create_task(notes.update_note(sb, acc, note.id, "second"))
        await _wait_until_blocked(sa, writer)
        await _remove_member_under_lock(sa, trip_id, member)
        with pytest.raises(HTTPException) as err:
            await writer
        assert err.value.status_code == 404
    async with maker() as s:
        assert (await s.scalars(select(PrivateNote))).all() == []
