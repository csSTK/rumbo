import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.trips.models import Trip, TripShareLink


async def _trip(db: AsyncSession) -> Trip:
    trip = Trip(title="Iceland", travel_style="road_trip")
    db.add(trip)
    await db.flush()
    return trip


async def test_share_link_defaults_to_active_and_unattributed(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    link = TripShareLink(trip_id=trip.id, token_hash="a" * 64)
    db_session.add(link)
    await db_session.flush()
    await db_session.refresh(link)
    assert link.id is not None
    assert link.created_at is not None
    assert link.revoked_at is None
    assert link.created_by_user_id is None


async def test_token_hash_is_unique(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    token_hash = uuid.uuid4().hex * 2
    db_session.add(TripShareLink(trip_id=trip.id, token_hash=token_hash))
    await db_session.flush()
    db_session.add(TripShareLink(trip_id=trip.id, token_hash=token_hash))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_token_hash_is_unique_across_trips(db_session: AsyncSession) -> None:
    first = await _trip(db_session)
    second = await _trip(db_session)
    token_hash = uuid.uuid4().hex * 2
    db_session.add(TripShareLink(trip_id=first.id, token_hash=token_hash))
    await db_session.flush()
    db_session.add(TripShareLink(trip_id=second.id, token_hash=token_hash))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_share_links_are_removed_with_their_trip(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    db_session.add(TripShareLink(trip_id=trip.id, token_hash=uuid.uuid4().hex * 2))
    await db_session.flush()
    await db_session.execute(delete(Trip).where(Trip.id == trip.id))
    remaining = await db_session.scalars(
        select(TripShareLink).where(TripShareLink.trip_id == trip.id)
    )
    assert list(remaining) == []


async def test_creator_deletion_keeps_link_unattributed(db_session: AsyncSession) -> None:
    user = User(email="creator@example.com")
    db_session.add(user)
    await db_session.flush()
    trip = await _trip(db_session)
    link = TripShareLink(
        trip_id=trip.id, token_hash=uuid.uuid4().hex * 2, created_by_user_id=user.id
    )
    db_session.add(link)
    await db_session.flush()
    await db_session.execute(delete(User).where(User.id == user.id))
    await db_session.refresh(link)
    assert link.created_by_user_id is None


async def test_only_one_active_link_per_trip(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    db_session.add(TripShareLink(trip_id=trip.id, token_hash=uuid.uuid4().hex * 2))
    await db_session.flush()
    db_session.add(TripShareLink(trip_id=trip.id, token_hash=uuid.uuid4().hex * 2))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_revoked_links_do_not_block_a_new_active_link(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    db_session.add(
        TripShareLink(
            trip_id=trip.id,
            token_hash=uuid.uuid4().hex * 2,
            revoked_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    db_session.add(TripShareLink(trip_id=trip.id, token_hash=uuid.uuid4().hex * 2))
    await db_session.flush()
