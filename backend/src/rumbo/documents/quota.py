"""Per-user storage quota over everything a user put into the file store: document vault files,
booking attachments and journal photos they uploaded (not those of a deleted trip), and imported
files still stored (kept until their drafts are handled). Sizes are the stored plaintext bytes
(photo plus thumbnail). Files stored before the quota existed have no recorded size and are not
counted."""

import uuid

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking, InboundEmail
from rumbo.common.errors import CodedHTTPException
from rumbo.documents.models import Document
from rumbo.journal.models import JournalPhoto
from rumbo.trips.models import Day, Trip

QUOTA_CODE = "storage_quota_exceeded"

# Files of a deleted trip stop counting at once (the worker erases them after the retention).
_live_trips = select(Trip.id).where(Trip.deleted_at.is_(None))


async def storage_used(db: AsyncSession, user_id: uuid.UUID) -> int:
    documents = await db.scalar(
        select(func.coalesce(func.sum(Document.size), 0)).where(Document.user_id == user_id)
    )
    attachments = await db.scalar(
        select(func.coalesce(func.sum(Booking.attachment_size), 0)).where(
            Booking.attachment_user_id == user_id,
            Booking.attachment_key.is_not(None),
            Booking.trip_id.in_(_live_trips),
        )
    )
    photos = await db.scalar(
        select(func.coalesce(func.sum(JournalPhoto.size), 0)).where(
            JournalPhoto.uploader_user_id == user_id,
            JournalPhoto.day_id.in_(select(Day.id).where(Day.trip_id.in_(_live_trips))),
        )
    )
    imports = await db.scalar(
        select(func.coalesce(func.sum(InboundEmail.file_size), 0)).where(
            InboundEmail.user_id == user_id,
            InboundEmail.kind == "file",
            InboundEmail.raw_object_key.is_not(None),
        )
    )
    return int(documents or 0) + int(attachments or 0) + int(photos or 0) + int(imports or 0)


async def ensure_room(
    db: AsyncSession, user_id: uuid.UUID, quota_bytes: int, adding: int = 0, *, replacing: int = 0
) -> None:
    """413 `storage_quota_exceeded` when storing `adding` more bytes (minus `replacing`, a file
    this upload replaces) would take the user over the quota. `adding=0` only asks whether the
    user is already over it."""
    if await storage_used(db, user_id) - replacing + adding > quota_bytes:
        raise CodedHTTPException(
            413,
            QUOTA_CODE,
            "Your storage quota is used up. Delete documents, attachments or photos first.",
        )
