"""Daily: delete raw booking mails after the retention window (rumbo-2m3.4).

The raw mail is the only sensitive copy (the drafts and metadata are what the review list
needs), so after `inbound_mail_retention_days` (default 30) the blob is deleted and the row's
`raw_object_key` cleared; the row stays with its drafts, status and the link from confirmed
bookings. Age counts from `created_at` (when we stored it), not the forgeable Date header. Mails
still `pending` are never purged: extraction needs them. Uploaded import files (`kind` "file") are
purged the same way if still stored after the window (the review deletes them earlier, once every
draft is handled).

Crash safe: per row, the key is cleared and committed first, then the blob is deleted. A crash
or storage error in between leaves an unreferenced blob, which the orphan sweep removes (also
the blobs left by a kill between `put_with` and the commit at ingest). The sweep only looks in
the inbound-mail storage directory and spares blobs younger than ORPHAN_GRACE, which may belong
to an ingest still in flight. Idempotent.
"""

import logging
import uuid
from datetime import datetime, timedelta

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.bookings.inbound import inbound_storage
from rumbo.bookings.models import InboundEmail
from rumbo.common.db import get_sessionmaker
from rumbo.common.storage import FileStorage, InvalidStorageKey
from rumbo.config import Settings, get_settings
from rumbo.jobs.runner import Job

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 24 * 60 * 60
ORPHAN_GRACE = timedelta(hours=1)
BATCH = 200


def get_storage(settings: Settings) -> FileStorage:
    return inbound_storage(settings)


async def _delete(storage: FileStorage, key: str) -> bool:
    try:
        await storage.delete(key)
    except OSError, InvalidStorageKey:
        logger.warning("inbound mail blob could not be deleted")
        return False
    return True


async def purge_inbound_mail(_session: AsyncSession, now: datetime) -> int:
    """Returns the number of raw mails purged. The runner's session only holds the lock."""
    settings = get_settings()
    sessionmaker = get_sessionmaker()
    storage = get_storage(settings)
    cutoff = now - timedelta(days=settings.inbound_mail_retention_days)
    purged = 0
    skipped: set[uuid.UUID] = set()
    while True:
        async with sessionmaker() as db:
            rows = (
                await db.execute(
                    select(InboundEmail.id, InboundEmail.raw_object_key)
                    .where(
                        InboundEmail.raw_object_key.is_not(None),
                        InboundEmail.status != "pending",
                        InboundEmail.created_at < cutoff,
                        InboundEmail.id.not_in(skipped),
                    )
                    .order_by(InboundEmail.created_at)
                    .limit(BATCH)
                )
            ).all()
        if not rows:
            break
        for email_id, key in rows:
            async with sessionmaker() as db:
                result = await db.execute(
                    update(InboundEmail)
                    .where(
                        InboundEmail.id == email_id,
                        InboundEmail.raw_object_key == key,
                        # a retry may have made it pending since the select: extraction needs it
                        InboundEmail.status != "pending",
                    )
                    .values(raw_object_key=None)
                )
                await db.commit()
            if result.rowcount != 1:  # type: ignore[attr-defined]
                skipped.add(email_id)
                continue
            if key is not None:
                await _delete(storage, key)
            purged += 1
    await _sweep_orphans(sessionmaker, storage, now)
    # temp files of crashed writes, in the inbound dir and in the documents/attachments root
    stale = (now - ORPHAN_GRACE).timestamp()
    for kind, target in (("inbound", storage), ("storage_dir", FileStorage(settings.storage_dir))):
        try:
            await target.sweep_temp_files(older_than=stale)
        except Exception as exc:
            # kind and exception type only: no paths, no mail content
            logger.warning("temp file sweep failed (%s): %s", kind, type(exc).__name__)
    return purged


async def _sweep_orphans(
    sessionmaker: async_sessionmaker[AsyncSession], storage: FileStorage, now: datetime
) -> None:
    limit = (now - ORPHAN_GRACE).timestamp()
    old = [key for key, mtime in await storage.list_blobs() if mtime < limit]
    failures = 0
    error_types: set[str] = set()
    for start in range(0, len(old), BATCH):
        chunk = old[start : start + BATCH]
        async with sessionmaker() as db:
            referenced = set(
                (
                    await db.scalars(
                        select(InboundEmail.raw_object_key).where(
                            InboundEmail.raw_object_key.in_(chunk)
                        )
                    )
                ).all()
            )
        for key in chunk:
            if key not in referenced:
                try:
                    await _delete(storage, key)
                except Exception as exc:  # CancelledError is a BaseException and propagates
                    failures += 1
                    error_types.add(type(exc).__name__)
    if failures:
        # one line per run (a broken storage fails every orphan): count and types only,
        # never keys, paths or exception text
        logger.warning(
            "orphan sweep: %d blob deletes failed unexpectedly (%s)",
            failures,
            ", ".join(sorted(error_types)),
        )


JOB = Job(name="inbound_mail_purge", func=purge_inbound_mail, interval_seconds=INTERVAL_SECONDS)
