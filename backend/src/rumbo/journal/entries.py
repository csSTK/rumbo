"""Journal entry writes (called by the sync registry): the author is always the caller on create
and never changes afterwards. Roles are checked by the caller (editors write, viewers read)."""

import uuid

from fastapi import HTTPException, status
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
    entry.text = text
    await db.commit()
    await db.refresh(entry)
    return entry


async def delete_entry(db: AsyncSession, access: TripAccess, entry_id: uuid.UUID) -> None:
    """Soft delete; deleting twice is a no-op."""
    entry = await db.get(JournalEntry, entry_id, populate_existing=True)
    if entry is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Journal entry not found")
    if entry.deleted_at is None:
        await _get_day(db, access, entry.day_id)
        entry.deleted_at = func.now()
        await db.commit()
