"""Booking test helpers: trip invites, attachment upload and the import-review fixtures."""

import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.bookings.models import Booking, InboundEmail
from rumbo.common.storage import FileStorage
from tests.bookings.conftest import Actor, new_booking, new_trip, with_storage


async def invite(owner: Actor, trip: str, email: str, role: str) -> None:
    r = await owner.invite(trip, email, role)
    assert r.status_code == 201, r.text


async def upload(
    actor: Actor, trip: str, booking: str, data: bytes, ctype: str, name: str = "t.bin"
):  # type: ignore[no-untyped-def]
    return await actor.client.post(
        f"/api/trips/{trip}/bookings/{booking}/attachment",
        files={"file": (name, data, ctype)},
        headers=actor._headers(),
    )


async def setup(make_actor, storage: FileStorage, max_bytes: int | None = None):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    with_storage(a, storage, max_bytes)
    t = await new_trip(a)
    b = await new_booking(a, t)
    return a, t, b


BASE = "/api/inbox/emails"
NOW = datetime(2026, 11, 10, 12, tzinfo=UTC)


def draft(**extra: Any) -> dict[str, Any]:
    return {
        "type": "accommodation",
        "provider": "Hotel Sol",
        "confirmation_code": "ABC123",
        "starts_at": "2027-05-01T14:00:00+00:00",
        "ends_at": "2027-05-03T10:00:00+00:00",
        "start_location": "Lisboa",
        "price_minor": 24050,
        "currency": "EUR",
        "details": {},
        **extra,
    }


async def make_email(
    db: AsyncSession,
    actor: Actor,
    *,
    status: str = "needs_review",
    drafts: list[dict[str, Any]] | None = None,
    error: str | None = None,
    raw_key: str | None = "a" * 32,
    subject: str = "Your booking",
    received_at: datetime = NOW,
) -> uuid.UUID:
    user = (await db.execute(select(User).where(User.email == actor.email))).scalar_one()
    row = InboundEmail(
        user_id=user.id,
        message_id=f"<{uuid.uuid4()}@x>",
        received_at=received_at,
        subject=subject,
        sender="hotel@example.com",
        raw_object_key=raw_key,
        status=status,
        error=error,
        extracted={
            "is_booking": True,
            "confidence": 0.9,
            "dropped": 0,
            "bookings": drafts if drafts is not None else [draft()],
        },
        extraction_attempts=3 if status == "failed" else 0,
        next_attempt_at=NOW if status == "failed" else None,
    )
    db.add(row)
    await db.flush()
    return row.id


async def bookings_of(db: AsyncSession, trip: str) -> list[Booking]:
    rows = await db.scalars(select(Booking).where(Booking.trip_id == uuid.UUID(trip)))
    return list(rows)


def confirm_url(email_id: object, index: int = 0) -> str:
    return f"{BASE}/{email_id}/drafts/{index}/confirm"


def body(trip: str, **fields: Any) -> dict[str, Any]:
    booking = {"type": "accommodation", "provider": "Hotel Sol", **fields}
    return {"trip_id": trip, "booking": booking}
