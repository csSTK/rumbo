"""Journal entry writes (called by the sync registry): the author is always the caller on create
and never changes afterwards. Roles are checked by the caller (editors write, viewers read); update
and delete are additionally limited here to the note author or the trip owner."""

import uuid
from collections.abc import Collection
from datetime import UTC, datetime

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import func

from rumbo.journal.models import JournalEntry
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day


async def _get_day(db: AsyncSession, access: TripAccess, day_id: uuid.UUID) -> Day:
    day = await db.get(Day, day_id)
    if day is None or day.trip_id != access.trip.id or day.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")
    return day


async def _get_entry(db: AsyncSession, access: TripAccess, entry_id: uuid.UUID) -> JournalEntry:
    entry = await db.get(JournalEntry, entry_id, populate_existing=True)
    if entry is None or entry.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Journal entry not found")
    await _get_day(db, access, entry.day_id)  # the entry must belong to this trip
    return entry


def _require_author_or_owner(access: TripAccess, entry: JournalEntry) -> None:
    if access.role != "owner" and entry.author_user_id != access.user.id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only the author or the owner may do this")


async def create_entry(
    db: AsyncSession, access: TripAccess, entry_id: uuid.UUID, day_id: uuid.UUID, text: str
) -> JournalEntry:
    await _get_day(db, access, day_id)
    entry = JournalEntry(id=entry_id, day_id=day_id, author_user_id=access.user.id, text=text)
    db.add(entry)
    await db.commit()
    await db.refresh(entry)
    return entry


async def update_entry(
    db: AsyncSession, access: TripAccess, entry_id: uuid.UUID, text: str
) -> JournalEntry:
    entry = await _get_entry(db, access, entry_id)
    _require_author_or_owner(access, entry)
    entry.text = text
    await db.commit()
    await db.refresh(entry)
    return entry


async def delete_entry(db: AsyncSession, access: TripAccess, entry_id: uuid.UUID) -> None:
    """Soft delete; deleting twice is a no-op."""
    entry = await db.get(JournalEntry, entry_id, populate_existing=True)
    if entry is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Journal entry not found")
    _require_author_or_owner(access, entry)
    if entry.deleted_at is None:
        await _get_day(db, access, entry.day_id)
        entry.deleted_at = func.now()
        await db.commit()


async def tombstone_for_days(db: AsyncSession, day_ids: Collection[uuid.UUID]) -> None:
    """Days were soft-deleted: soft-delete their entries too (version bumped by the ORM) and clear
    the text, so devices pull a tombstone and no content stays behind. The caller commits."""
    if not day_ids:
        return
    entries = await db.scalars(
        select(JournalEntry).where(
            JournalEntry.deleted_at.is_(None), JournalEntry.day_id.in_(day_ids)
        )
    )
    now = datetime.now(UTC)
    for entry in entries:
        entry.deleted_at = now
        entry.text = ""
