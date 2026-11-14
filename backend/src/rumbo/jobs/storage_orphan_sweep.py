"""Daily: delete document and booking-attachment blobs that no row references (rumbo-zmi.57).

Deleting a document or an attachment commits the row change first and removes the blob
best-effort afterwards, so a storage error leaves an unreferenced encrypted blob (as does a kill
between the blob write and the commit at upload). This sweep removes them. It only looks in the
storage root's shard directories (the inbound-mail subdirectory has its own sweep) and spares
blobs younger than ORPHAN_GRACE, which may belong to an upload whose row is not committed yet.
A blob is kept when any document, booking (soft-deleted too) or inbound mail row references it
(older installs kept raw mails in the root) or a journal photo or thumbnail. Idempotent;
stale `.tmp` files are handled by the inbound mail purge job.
"""

import logging
from datetime import datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking, InboundEmail
from rumbo.common.db import get_sessionmaker
from rumbo.common.storage import FileStorage, InvalidStorageKey
from rumbo.config import get_settings
from rumbo.documents.models import Document
from rumbo.jobs.runner import Job
from rumbo.journal.models import JournalPhoto

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 24 * 60 * 60
ORPHAN_GRACE = timedelta(hours=1)
BATCH = 200


def get_storage() -> FileStorage:
    return FileStorage(get_settings().storage_dir)


async def sweep_storage_orphans(_session: AsyncSession, now: datetime) -> int:
    """Returns the number of orphan blobs removed. The runner's session only holds the lock."""
    sessionmaker = get_sessionmaker()
    storage = get_storage()
    limit = (now - ORPHAN_GRACE).timestamp()
    old = [key for key, mtime in await storage.list_blobs() if mtime < limit]
    removed = 0
    for start in range(0, len(old), BATCH):
        chunk = old[start : start + BATCH]
        async with sessionmaker() as db:
            referenced: set[str | None] = set()
            for column in (
                Document.storage_key,
                Booking.attachment_key,
                InboundEmail.raw_object_key,
                JournalPhoto.storage_key,
                JournalPhoto.thumb_key,
            ):
                referenced.update((await db.scalars(select(column).where(column.in_(chunk)))).all())
        for key in chunk:
            if key in referenced:
                continue
            try:
                await storage.delete(key)
            except (OSError, InvalidStorageKey):
                logger.warning("orphan blob could not be deleted")
                continue
            removed += 1
    return removed


JOB = Job(
    name="storage_orphan_sweep", func=sweep_storage_orphans, interval_seconds=INTERVAL_SECONDS
)
