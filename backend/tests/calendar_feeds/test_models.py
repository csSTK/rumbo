import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.calendar_feeds.models import CalendarFeed
from rumbo.trips.models import Trip


async def _trip(db: AsyncSession) -> Trip:
    trip = Trip(title="Iceland", travel_style="road_trip")
    db.add(trip)
    await db.flush()
    return trip


async def _user(db: AsyncSession) -> User:
    user = User(email=f"{uuid.uuid4().hex[:8]}@example.com")
    db.add(user)
    await db.flush()
    return user


def _hash() -> str:
    return uuid.uuid4().hex * 2


async def test_feed_defaults_to_active(db_session: AsyncSession) -> None:
    trip, user = await _trip(db_session), await _user(db_session)
    feed = CalendarFeed(trip_id=trip.id, user_id=user.id, token_hash=_hash())
    db_session.add(feed)
    await db_session.flush()
    await db_session.refresh(feed)
    assert feed.id is not None
    assert feed.created_at is not None
    assert feed.updated_at is not None
    assert feed.revoked_at is None


async def test_rejects_second_active_feed_for_same_trip_and_user(db_session: AsyncSession) -> None:
    trip, user = await _trip(db_session), await _user(db_session)
    db_session.add(CalendarFeed(trip_id=trip.id, user_id=user.id, token_hash=_hash()))
    await db_session.flush()
    db_session.add(CalendarFeed(trip_id=trip.id, user_id=user.id, token_hash=_hash()))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_revoked_feed_does_not_block_a_new_active_one(db_session: AsyncSession) -> None:
    trip, user = await _trip(db_session), await _user(db_session)
    db_session.add(
        CalendarFeed(
            trip_id=trip.id, user_id=user.id, token_hash=_hash(), revoked_at=datetime.now(UTC)
        )
    )
    await db_session.flush()
    db_session.add(CalendarFeed(trip_id=trip.id, user_id=user.id, token_hash=_hash()))
    await db_session.flush()


async def test_allows_active_feeds_for_different_users_and_trips(db_session: AsyncSession) -> None:
    first_trip, second_trip = await _trip(db_session), await _trip(db_session)
    first_user, second_user = await _user(db_session), await _user(db_session)
    for trip, user in (
        (first_trip, first_user),
        (first_trip, second_user),
        (second_trip, first_user),
    ):
        db_session.add(CalendarFeed(trip_id=trip.id, user_id=user.id, token_hash=_hash()))
    await db_session.flush()


async def test_rejects_duplicate_token_hash(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    first, second = await _user(db_session), await _user(db_session)
    token_hash = _hash()
    db_session.add(CalendarFeed(trip_id=trip.id, user_id=first.id, token_hash=token_hash))
    await db_session.flush()
    db_session.add(CalendarFeed(trip_id=trip.id, user_id=second.id, token_hash=token_hash))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_feeds_are_removed_with_their_trip(db_session: AsyncSession) -> None:
    trip, user = await _trip(db_session), await _user(db_session)
    db_session.add(CalendarFeed(trip_id=trip.id, user_id=user.id, token_hash=_hash()))
    await db_session.flush()
    await db_session.execute(delete(Trip).where(Trip.id == trip.id))
    remaining = await db_session.scalars(
        select(CalendarFeed).where(CalendarFeed.user_id == user.id)
    )
    assert list(remaining) == []


async def test_feeds_are_removed_with_their_user(db_session: AsyncSession) -> None:
    trip, user = await _trip(db_session), await _user(db_session)
    db_session.add(CalendarFeed(trip_id=trip.id, user_id=user.id, token_hash=_hash()))
    await db_session.flush()
    await db_session.execute(delete(User).where(User.id == user.id))
    remaining = await db_session.scalars(
        select(CalendarFeed).where(CalendarFeed.trip_id == trip.id)
    )
    assert list(remaining) == []
