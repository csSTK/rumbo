import re
from datetime import UTC, datetime

import pytest
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.auth.service import get_or_create_user
from rumbo.bookings.models import Booking, InboundEmail
from rumbo.trips.models import Trip


async def _user(db: AsyncSession, email: str = "a@example.com") -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


async def _inbound(db: AsyncSession, user: User, **overrides: object) -> InboundEmail:
    fields: dict[str, object] = {
        "user_id": user.id,
        "received_at": datetime(2026, 11, 10, 8, 0, tzinfo=UTC),
        "subject": "Your booking",
        "sender": "bookings@example.com",
        "raw_object_key": "inbound/abc.eml",
    }
    fields.update(overrides)
    email = InboundEmail(**fields)
    db.add(email)
    await db.flush()
    return email


async def test_defaults_to_pending_without_extraction(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    email = await _inbound(db_session, user)
    assert email.status == "pending"
    assert email.extracted is None and email.error is None
    assert email.created_at is not None


async def test_status_check_rejects_unknown_status(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await _inbound(db_session, user, status="archived")


async def test_each_documented_status_is_accepted(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    for status in ("pending", "parsed", "needs_review", "failed", "ignored"):
        await _inbound(db_session, user, status=status)
    rows = (await db_session.scalars(select(InboundEmail.status))).all()
    assert set(rows) == {"pending", "parsed", "needs_review", "failed", "ignored"}


async def test_deleting_inbound_email_clears_booking_link(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    email = await _inbound(db_session, user, status="needs_review")
    trip = Trip(title="Portugal", travel_style="road_trip")
    db_session.add(trip)
    await db_session.flush()
    booking = Booking(trip_id=trip.id, type="train", source="email", inbound_email_id=email.id)
    db_session.add(booking)
    await db_session.flush()

    booking_id = booking.id
    await db_session.execute(delete(InboundEmail).where(InboundEmail.id == email.id))
    db_session.expire(booking)
    refreshed = await db_session.get(Booking, booking_id)
    assert refreshed is not None
    assert refreshed.inbound_email_id is None


async def test_user_delete_cascades_to_inbound_emails(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    await _inbound(db_session, user)
    await db_session.execute(delete(User).where(User.id == user.id))
    rows = (await db_session.scalars(select(InboundEmail))).all()
    assert rows == []


async def test_inbox_token_is_unique(db_session: AsyncSession) -> None:
    a = await _user(db_session, "a@example.com")
    b = await _user(db_session, "b@example.com")
    b.inbox_token = a.inbox_token
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            await db_session.flush()


async def test_inbox_token_is_stable_and_unguessable(db_session: AsyncSession) -> None:
    first = await get_or_create_user(db_session, "a@example.com")
    token = first.inbox_token
    # Logging in again (get-or-create on an existing user) must not rotate the token.
    again = await get_or_create_user(db_session, "a@example.com")
    assert again.id == first.id
    assert again.inbox_token == token
    # 128+ bits of randomness, URL-safe, so it can sit in an email local part.
    assert len(token) >= 22
    assert re.fullmatch(r"[A-Za-z0-9_-]+", token)
