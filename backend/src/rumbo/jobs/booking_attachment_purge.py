"""Daily: delete attachment files of bookings that were soft-deleted long ago (rumbo-11y.26).

A deleted booking stays as a sync tombstone, but its (encrypted) file is of no use any more once
offline clients have had time to pick up the delete. After RETENTION_DAYS the key is cleared and
committed first (through the ORM, so `version` and `attachment_version` change and the tombstone
says `has_attachment` false), then the blob is deleted. A crash or storage error in between
leaves an unreferenced blob that the storage orphan sweep removes. Idempotent.
"""

import logging
import uuid
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking
from rumbo.common.db import get_sessionmaker
from rumbo.common.storage import FileStorage, InvalidStorageKey
from rumbo.config import get_settings
from rumbo.jobs.runner import Job

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 24 * 60 * 60
RETENTION_DAYS = 30
BATCH = 200


def get_storage() -> FileStorage:
    return FileStorage(get_settings().storage_dir)


async def purge_booking_attachments(_session: AsyncSession, now: datetime) -> int:
    """Returns the number of bookings whose file was purged. The runner's session holds the lock."""
    sessionmaker = get_sessionmaker()
    storage = get_storage()
    cutoff = now - timedelta(days=RETENTION_DAYS)
    purged = 0
    while True:
        async with sessionmaker() as db:
            ids: list[uuid.UUID] = list(
                (
                    await db.scalars(
                        select(Booking.id)
                        .where(
                            Booking.deleted_at.is_not(None),
                            Booking.deleted_at < cutoff,
                            Booking.attachment_key.is_not(None),
                        )
                        .limit(BATCH)
                    )
                ).all()
            )
        if not ids:
            break
        for booking_id in ids:
            async with sessionmaker() as db:
                booking = await db.scalar(
                    select(Booking).where(Booking.id == booking_id).with_for_update()
                )
                key = booking.attachment_key if booking else None
                if booking is None or key is None:
                    continue
                booking.attachment_key = None
                booking.attachment_size = None
                booking.attachment_user_id = None
                booking.attachment_version += 1
                await db.commit()
            try:
                await storage.delete(key)
            except OSError, InvalidStorageKey:
                logger.warning("booking attachment blob could not be deleted")
            purged += 1
    return purged


JOB = Job(
    name="booking_attachment_purge",
    func=purge_booking_attachments,
    interval_seconds=INTERVAL_SECONDS,
)
