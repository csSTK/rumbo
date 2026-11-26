"""Member calendar feeds: a secret subscription URL per member and trip.

The token is random (`secrets.token_urlsafe`), shown once and stored as a SHA-256 hash. A
member has at most one active feed per trip: creating a new one revokes the old one (the
trip row is locked and a partial unique index backs it up). Only the caller's own feed is
ever read or changed. Leaving or being removed revokes the feed.
"""

import secrets
import uuid
from datetime import UTC, datetime

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.calendar_feeds.models import CalendarFeed
from rumbo.calendar_feeds.schemas import CalendarFeedOut, CalendarFeedStatus
from rumbo.common.auth import hash_token
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Trip, TripMember


async def _revoke(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> None:
    await db.execute(
        update(CalendarFeed)
        .where(
            CalendarFeed.trip_id == trip_id,
            CalendarFeed.user_id == user_id,
            CalendarFeed.revoked_at.is_(None),
        )
        .values(revoked_at=datetime.now(UTC))
    )


async def revoke_member_feed(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """Revoke the user's active feed without committing (the caller's transaction owns it)."""
    await _revoke(db, trip_id, user_id)


async def feed_status(
    db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID
) -> CalendarFeedStatus:
    created_at = await db.scalar(
        select(CalendarFeed.created_at).where(
            CalendarFeed.trip_id == trip_id,
            CalendarFeed.user_id == user_id,
            CalendarFeed.revoked_at.is_(None),
        )
    )
    return CalendarFeedStatus(active=created_at is not None, created_at=created_at)


async def create_or_rotate(
    db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID, public_app_url: str
) -> CalendarFeedOut:
    await lock_trip(db, trip_id)
    await _revoke(db, trip_id, user_id)
    token = secrets.token_urlsafe(32)
    feed = CalendarFeed(trip_id=trip_id, user_id=user_id, token_hash=hash_token(token))
    db.add(feed)
    await db.commit()
    await db.refresh(feed)
    return CalendarFeedOut(
        url=f"{public_app_url.rstrip('/')}/api/calendar/{token}.ics", created_at=feed.created_at
    )


async def revoke(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> None:
    await _revoke(db, trip_id, user_id)
    await db.commit()


async def resolve_feed(db: AsyncSession, token: str) -> CalendarFeed | None:
    """The active feed for `token`, or None when it is unknown, revoked, its trip is deleted
    or its user is no longer a member (all indistinguishable to the caller)."""
    return await db.scalar(
        select(CalendarFeed)
        .join(Trip, Trip.id == CalendarFeed.trip_id)
        .join(
            TripMember,
            (TripMember.trip_id == CalendarFeed.trip_id)
            & (TripMember.user_id == CalendarFeed.user_id),
        )
        .where(
            CalendarFeed.token_hash == hash_token(token),
            CalendarFeed.revoked_at.is_(None),
            Trip.deleted_at.is_(None),
        )
    )
