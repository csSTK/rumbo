"""Photos and GPX tracks of days that were soft-deleted."""

import uuid
from collections.abc import Collection

from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.journal.models import JournalPhoto, TripTrack


async def purge_for_days(db: AsyncSession, day_ids: Collection[uuid.UUID]) -> None:
    """Delete the photo and track rows of the given days in the caller's transaction (the caller
    commits). Their encrypted blobs are then unreferenced and removed by `storage_orphan_sweep`
    after its grace period, so a rolled-back transaction never loses a blob."""
    if not day_ids:
        return
    await db.execute(delete(JournalPhoto).where(JournalPhoto.day_id.in_(day_ids)))
    await db.execute(delete(TripTrack).where(TripTrack.day_id.in_(day_ids)))
