"""Day absences: members who skip a day (absent = row; no row = takes part).

Roles are checked by the caller (editors and owners write, for any member; viewers read). Rows are
soft-deleted so synced clients pull tombstones; a member's rows go when the member is removed or
leaves, a day's rows go with the day.
"""

import uuid
from collections.abc import Collection

from fastapi import HTTPException, status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.sql import func

from rumbo.common.errors import CodedHTTPException
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day, DayAbsence, TripMember


def _invalid(message: str) -> HTTPException:
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, message)


async def create_absence(
    db: AsyncSession,
    access: TripAccess,
    absence_id: uuid.UUID,
    day_id: uuid.UUID,
    user_id: uuid.UUID,
) -> DayAbsence:
    day = await db.get(Day, day_id)
    if day is None or day.trip_id != access.trip.id or day.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")
    if await db.get(TripMember, (access.trip.id, user_id)) is None:
        raise _invalid("user_id must be a member of the trip")
    existing = await db.scalar(
        select(DayAbsence.id).where(
            DayAbsence.day_id == day_id,
            DayAbsence.user_id == user_id,
            DayAbsence.deleted_at.is_(None),
        )
    )
    if existing is not None:
        raise CodedHTTPException(422, "already_absent", "This member is already absent that day")
    absence = DayAbsence(id=absence_id, trip_id=access.trip.id, day_id=day_id, user_id=user_id)
    db.add(absence)
    await db.commit()
    await db.refresh(absence)
    return absence


async def delete_absence(db: AsyncSession, access: TripAccess, absence_id: uuid.UUID) -> None:
    """Soft delete; deleting twice is a no-op."""
    absence = await db.get(DayAbsence, absence_id, populate_existing=True)
    if absence is None or absence.trip_id != access.trip.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Absence not found")
    if absence.deleted_at is None:
        absence.deleted_at = func.now()
        await db.commit()


async def _soft_delete(db: AsyncSession, *where) -> None:  # type: ignore[no-untyped-def]
    await db.execute(
        update(DayAbsence)
        .where(DayAbsence.deleted_at.is_(None), *where)
        .values(deleted_at=func.now(), version=DayAbsence.version + 1, updated_at=func.now())
        .execution_options(synchronize_session=False)
    )


async def clear_member(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """Soft-delete a removed member's absences in the trip. Does not commit."""
    await _soft_delete(db, DayAbsence.trip_id == trip_id, DayAbsence.user_id == user_id)


async def clear_days(db: AsyncSession, day_ids: Collection[uuid.UUID]) -> None:
    """Soft-delete the absences of days that were just soft-deleted. Does not commit."""
    if day_ids:
        await _soft_delete(db, DayAbsence.day_id.in_(day_ids))
