"""Private note writes (called by the sync registry and by member/day/stop cleanup).

Notes belong to their author alone: the author is always the caller on create and never changes;
lookups are scoped to the author by the sync registry. Any trip member (viewers too) may write
their own notes, so roles are checked by the caller with the `viewer` minimum.
"""

import uuid
from collections.abc import Collection
from datetime import UTC, datetime

from fastapi import HTTPException, status
from sqlalchemy import delete, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.notes.models import NOTE_TEXT_MAX, PrivateNote
from rumbo.trips.access import TripAccess
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Day, Stop, TripMember
from rumbo.trips.ordering import invalid


class NoteExists(HTTPException):
    """The author already has a live note for the target; `note` is that existing row (the
    author's own, so nothing of another member is revealed). Sync answers it as a conflict."""

    def __init__(self, note: PrivateNote) -> None:
        super().__init__(status.HTTP_422_UNPROCESSABLE_CONTENT, "You already have a note here")
        self.note = note


async def _live_note(db: AsyncSession, note_id: uuid.UUID, author: uuid.UUID) -> PrivateNote:
    note = await db.get(PrivateNote, note_id, populate_existing=True)
    if note is None or note.author_user_id != author or note.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Note not found")
    return note


async def _lock_and_check_author(db: AsyncSession, access: TripAccess) -> None:
    """Trip row first (like member removal), then the author must still be a member: a note
    written after the author left would outlive `delete_member_notes`."""
    await lock_trip(db, access.trip.id)
    member = await db.get(TripMember, (access.trip.id, access.user.id), populate_existing=True)
    if member is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Trip not found")


async def _check_target(
    db: AsyncSession, access: TripAccess, day_id: uuid.UUID | None, stop_id: uuid.UUID | None
) -> None:
    if day_id is not None and stop_id is not None:
        raise invalid("A note targets the trip, a day or a stop, not several")
    trip_id = access.trip.id
    if day_id is not None:
        day = await db.get(Day, day_id)
        if day is None or day.trip_id != trip_id or day.deleted_at is not None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")
    if stop_id is not None:
        stop = await db.get(Stop, stop_id)
        day = None if stop is None else await db.get(Day, stop.day_id)
        if stop is None or stop.deleted_at is not None or day is None or day.trip_id != trip_id:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Stop not found")


async def create_note(
    db: AsyncSession,
    access: TripAccess,
    note_id: uuid.UUID,
    text: str,
    day_id: uuid.UUID | None = None,
    stop_id: uuid.UUID | None = None,
) -> PrivateNote:
    await _lock_and_check_author(db, access)
    await _check_target(db, access, day_id, stop_id)
    author = access.user.id
    existing = select(PrivateNote).where(
        PrivateNote.author_user_id == author,
        PrivateNote.trip_id == access.trip.id,
        PrivateNote.deleted_at.is_(None),
        PrivateNote.day_id.is_(None) if day_id is None else PrivateNote.day_id == day_id,
        PrivateNote.stop_id.is_(None) if stop_id is None else PrivateNote.stop_id == stop_id,
    )
    found = await db.scalar(existing.execution_options(populate_existing=True))
    if found is not None:
        raise NoteExists(found)
    note = PrivateNote(
        id=note_id,
        trip_id=access.trip.id,
        author_user_id=author,
        day_id=day_id,
        stop_id=stop_id,
        text=text,
    )
    db.add(note)
    await db.commit()
    await db.refresh(note)
    return note


async def update_note(
    db: AsyncSession, access: TripAccess, note_id: uuid.UUID, text: str
) -> PrivateNote:
    await _lock_and_check_author(db, access)
    note = await _live_note(db, note_id, access.user.id)
    note.text = text
    await db.commit()
    await db.refresh(note)
    return note


async def delete_note(db: AsyncSession, access: TripAccess, note_id: uuid.UUID) -> None:
    """Soft delete; deleting twice is a no-op."""
    await _lock_and_check_author(db, access)
    note = await db.get(PrivateNote, note_id, populate_existing=True)
    if note is None or note.author_user_id != access.user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Note not found")
    if note.deleted_at is None:
        note.deleted_at = datetime.now(UTC)
        await db.commit()


async def delete_member_notes(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """A member left or was removed: their notes go (hard delete, they can no longer sync).
    The caller commits."""
    await db.execute(
        delete(PrivateNote).where(
            PrivateNote.trip_id == trip_id, PrivateNote.author_user_id == user_id
        )
    )


async def tombstone_for_targets(
    db: AsyncSession, day_ids: Collection[uuid.UUID], stop_ids: Collection[uuid.UUID]
) -> None:
    """Days or stops were soft-deleted: soft-delete the notes on them too and clear the text, so
    the authors' devices pull a tombstone and no content stays behind. The caller commits."""
    if not day_ids and not stop_ids:
        return
    notes = await db.scalars(
        select(PrivateNote).where(
            PrivateNote.deleted_at.is_(None),
            or_(PrivateNote.day_id.in_(day_ids), PrivateNote.stop_id.in_(stop_ids)),
        )
    )
    now = datetime.now(UTC)
    for note in notes:
        note.deleted_at = now
        note.text = ""


async def move_to_trip_notes(
    db: AsyncSession,
    day_ids: Collection[uuid.UUID],
    stop_ids: Collection[uuid.UUID],
    spared: Collection[uuid.UUID] = (),
) -> None:
    """Days or stops are soft-deleted but the notes on them must survive (undo deletes): each
    note becomes its author's trip note, so the author still reads it and nobody else learns it
    existed. An author who already has a trip note gets the text appended and the moved note is
    tombstoned; if both texts exceed `NOTE_TEXT_MAX` together, the note stays where it is, since
    text is never cut. `spared`: notes the same push deletes, left for that delete. The caller
    commits."""
    if not day_ids and not stop_ids:
        return
    notes = (
        await db.scalars(
            select(PrivateNote)
            .where(
                PrivateNote.deleted_at.is_(None),
                PrivateNote.id.not_in(spared),
                or_(PrivateNote.day_id.in_(day_ids), PrivateNote.stop_id.in_(stop_ids)),
            )
            .order_by(PrivateNote.created_at, PrivateNote.id)
        )
    ).all()
    now = datetime.now(UTC)
    for note in notes:
        trip_note = await db.scalar(
            select(PrivateNote).where(
                PrivateNote.author_user_id == note.author_user_id,
                PrivateNote.trip_id == note.trip_id,
                PrivateNote.day_id.is_(None),
                PrivateNote.stop_id.is_(None),
                PrivateNote.deleted_at.is_(None),
            )
        )
        if trip_note is None:
            note.day_id = None
            note.stop_id = None
            await db.flush()
            continue
        joined = f"{trip_note.text}\n\n{note.text}" if trip_note.text else note.text
        if len(joined) > NOTE_TEXT_MAX:
            continue
        trip_note.text = joined
        note.deleted_at = now
        note.text = ""
