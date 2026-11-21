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
from sqlalchemy.sql.elements import ColumnElement

from rumbo.auth.models import User
from rumbo.common.errors import CodedHTTPException
from rumbo.trips.access import TripAccess
from rumbo.trips.locks import lock_trip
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
    # Trip row first, like member removal and day deletes: the checks below then see their
    # committed result, so no absence lands for a removed member or a deleted day.
    await lock_trip(db, access.trip.id)
    day = await db.get(Day, day_id, populate_existing=True)
    if day is None or day.trip_id != access.trip.id or day.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")
    if await db.get(TripMember, (access.trip.id, user_id), populate_existing=True) is None:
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


async def _soft_delete(db: AsyncSession, *where: ColumnElement[bool]) -> None:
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


BLANK_NAME = "A member"


async def absent_names_by_day(
    db: AsyncSession, trip_id: uuid.UUID, day_ids: Collection[uuid.UUID] | None = None
) -> dict[uuid.UUID, list[str]]:
    """Display names of the members absent per live day (live absences only), sorted. For prompts:
    never emails or ids; a member without a display name shows as "A member". The names are user
    text, so callers wrap them as untrusted. Days without absences are not in the result."""
    query = (
        select(DayAbsence.day_id, User.display_name)
        .join(Day, Day.id == DayAbsence.day_id)
        .join(User, User.id == DayAbsence.user_id)
        .join(
            TripMember,
            (TripMember.trip_id == DayAbsence.trip_id) & (TripMember.user_id == DayAbsence.user_id),
        )
        .where(
            DayAbsence.trip_id == trip_id,
            DayAbsence.deleted_at.is_(None),
            Day.deleted_at.is_(None),
        )
    )
    if day_ids is not None:
        query = query.where(DayAbsence.day_id.in_(day_ids))
    out: dict[uuid.UUID, list[str]] = {}
    for day_id, name in (await db.execute(query)).all():
        out.setdefault(day_id, []).append(name.strip() or BLANK_NAME)
    return {k: sorted(v) for k, v in out.items()}
