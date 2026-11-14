"""Import review: the user's inbound emails and their drafts (rumbo-2m3.4).

Everything is scoped to the current user's own emails (others are 404). Drafts are untrusted
proposals: a Booking only comes from `confirm_draft`, with the fields the client sends,
validated by the bookings service, in a trip where the user is editor. Draft state lives in
`extracted.bookings[i]` (`confirmed_booking_id`, `dismissed`) and changes under a row lock,
together with the Booking insert, so a draft yields at most one booking.
"""

import copy
import uuid
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.bookings import service
from rumbo.bookings.inbox_schemas import ConfirmDraftIn, DraftOut, InboundEmailOut
from rumbo.bookings.models import Booking, InboundEmail
from rumbo.bookings.schemas import BookingOut
from rumbo.trips.access import get_trip_access

DEFAULT_STATUSES = ("pending", "needs_review", "failed")


def _conflict(message: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, message)


def _drafts(row: InboundEmail) -> list[dict[str, Any]]:
    drafts = (row.extracted or {}).get("bookings")
    return drafts if isinstance(drafts, list) else []


def to_out(row: InboundEmail) -> InboundEmailOut:
    drafts = [
        DraftOut.model_validate({**d, "index": i})
        for i, d in enumerate(_drafts(row))
        if isinstance(d, dict)
    ]
    return InboundEmailOut(
        id=row.id,
        received_at=row.received_at,
        subject=row.subject,
        sender=row.sender,
        status=row.status,
        error=row.error,
        drafts=drafts,
        raw_available=row.raw_object_key is not None,
    )


async def _get(db: AsyncSession, user: User, email_id: uuid.UUID, *, lock: bool) -> InboundEmail:
    query = select(InboundEmail).where(InboundEmail.id == email_id, InboundEmail.user_id == user.id)
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    row = await db.scalar(query)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Email not found")
    return row


async def list_emails(
    db: AsyncSession, user: User, statuses: tuple[str, ...] | None
) -> list[InboundEmailOut]:
    rows = await db.scalars(
        select(InboundEmail)
        .where(
            InboundEmail.user_id == user.id,
            InboundEmail.status.in_(statuses or DEFAULT_STATUSES),
        )
        .order_by(InboundEmail.received_at.desc(), InboundEmail.id)
    )
    return [to_out(r) for r in rows]


async def get_email(db: AsyncSession, user: User, email_id: uuid.UUID) -> InboundEmailOut:
    return to_out(await _get(db, user, email_id, lock=False))


def _open_draft(row: InboundEmail, index: int) -> dict[str, Any]:
    """The draft at `index` of a row awaiting review, or 404 / 409."""
    if row.status != "needs_review":
        raise _conflict("This email is not awaiting review")
    drafts = _drafts(row)
    if not 0 <= index < len(drafts) or not isinstance(drafts[index], dict):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Draft not found")
    if drafts[index].get("confirmed_booking_id") or drafts[index].get("dismissed"):
        raise _conflict("This draft was already handled")
    return drafts[index]


def _store(row: InboundEmail, drafts: list[dict[str, Any]]) -> None:
    """Write the drafts back (a new object, so the JSONB change is detected) and finish the row
    once every draft is confirmed or dismissed."""
    row.extracted = {**(row.extracted or {}), "bookings": drafts}
    if all(d.get("confirmed_booking_id") or d.get("dismissed") for d in drafts):
        row.status = "parsed"


async def confirm_draft(
    db: AsyncSession, user: User, email_id: uuid.UUID, index: int, body: ConfirmDraftIn
) -> BookingOut:
    row = await _get(db, user, email_id, lock=True)
    _open_draft(row, index)
    access = await get_trip_access(db, user, body.trip_id, "editor")
    try:
        booking = await service.add_booking(
            db,
            access,
            body.booking,
            source="email",
            inbound_email_id=row.id,
            default_travellers=[user.id],
        )
        drafts = copy.deepcopy(_drafts(row))
        drafts[index]["confirmed_booking_id"] = str(booking.id)
        _store(row, drafts)
        await db.commit()
    except IntegrityError:
        await db.rollback()
        # A concurrent insert of the same id: judge it like create_booking does, so another
        # trip's booking id is not revealed.
        existing = await db.get(Booking, body.booking.id) if body.booking.id is not None else None
        raise service.id_taken(
            existing.trip_id if existing is not None else None, body.trip_id
        ) from None
    return BookingOut.from_model(booking)


async def dismiss_draft(
    db: AsyncSession, user: User, email_id: uuid.UUID, index: int
) -> InboundEmailOut:
    row = await _get(db, user, email_id, lock=True)
    _open_draft(row, index)
    drafts = copy.deepcopy(_drafts(row))
    drafts[index]["dismissed"] = True
    _store(row, drafts)
    await db.commit()
    return to_out(row)


async def ignore_email(db: AsyncSession, user: User, email_id: uuid.UUID) -> InboundEmailOut:
    row = await _get(db, user, email_id, lock=True)
    if row.status not in ("needs_review", "failed", "pending"):
        raise _conflict("This email cannot be ignored")
    row.status = "ignored"
    await db.commit()
    return to_out(row)


async def retry_email(db: AsyncSession, user: User, email_id: uuid.UUID) -> InboundEmailOut:
    """Back to `pending` for another extraction; only failed mails whose raw copy still exists."""
    row = await _get(db, user, email_id, lock=True)
    if row.status != "failed":
        raise _conflict("Only failed emails can be retried")
    if row.raw_object_key is None:
        raise _conflict("The original email was deleted after the retention period")
    row.status = "pending"
    row.error = None
    row.extraction_attempts = 0
    row.next_attempt_at = None
    await db.commit()
    return to_out(row)
