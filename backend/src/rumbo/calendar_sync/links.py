"""Per-trip calendar links: one member's external calendar a trip is pushed to.

Only the caller's own link is ever read or changed. Disabling, leaving the trip, being removed
and deleting the trip never delete remote events here: the link goes to `removing` and its
event map rows to `delete_remote`, and the push job deletes the events and then the link.
"""

import uuid

from fastapi import status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.calendar_sync import service
from rumbo.calendar_sync.accounts import CalendarProviders
from rumbo.calendar_sync.models import CalendarEventMap, TripCalendarLink
from rumbo.calendar_sync.schemas import CalendarLinkOut
from rumbo.common.errors import CodedHTTPException


def link_view(link: TripCalendarLink | None) -> CalendarLinkOut:
    if link is None:
        return CalendarLinkOut(enabled=False)
    return CalendarLinkOut(
        enabled=link.status == "active",
        calendar_id=link.calendar_id,
        calendar_name=link.calendar_name,
        status=link.status,
        last_pushed_at=link.last_pushed_at,
        last_pulled_at=link.last_pulled_at,
    )


async def get_link(
    db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID
) -> TripCalendarLink | None:
    return await db.scalar(
        select(TripCalendarLink).where(
            TripCalendarLink.trip_id == trip_id, TripCalendarLink.user_id == user_id
        )
    )


async def enable(
    db: AsyncSession,
    trip_id: uuid.UUID,
    user_id: uuid.UUID,
    calendar_id: str,
    providers: CalendarProviders,
) -> TripCalendarLink:
    """Create the caller's link or confirm the same calendar again (idempotent)."""
    account = await service.get_account(db, user_id)
    if account is None:
        raise CodedHTTPException(
            status.HTTP_409_CONFLICT, "no_calendar_account", "No calendar is connected"
        )
    # Also rejects an account that needs reconnecting (409) before anything is written.
    calendars = await service.list_calendars(db, user_id, providers)
    chosen = next((c for c in calendars if c.id == calendar_id), None)
    if chosen is None or not chosen.writable:
        raise CodedHTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "unknown_calendar",
            "The calendar is not one of your writable calendars",
        )
    link = await get_link(db, trip_id, user_id)
    if link is not None:
        if link.status == "removing":
            raise CodedHTTPException(
                status.HTTP_409_CONFLICT,
                "calendar_link_removing",
                "The previous calendar link is still being removed",
            )
        if link.calendar_id != calendar_id:
            # The events already created would stay behind in the old calendar.
            raise CodedHTTPException(
                status.HTTP_409_CONFLICT,
                "calendar_change_requires_disable",
                "Turn the sync off before choosing another calendar",
            )
        link.calendar_name = chosen.name
    else:
        link = TripCalendarLink(
            trip_id=trip_id,
            user_id=user_id,
            account_id=account.id,
            calendar_id=chosen.id,
            calendar_name=chosen.name,
        )
        db.add(link)
    await db.commit()
    return link


async def mark_removing(
    db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID | None = None
) -> None:
    """Queue the remote cleanup of one member's link (or of every link of the trip).

    Does not commit: the caller's transaction owns it. Idempotent."""
    where = [TripCalendarLink.trip_id == trip_id]
    if user_id is not None:
        where.append(TripCalendarLink.user_id == user_id)
    link_ids = select(TripCalendarLink.id).where(*where)
    await db.execute(
        update(CalendarEventMap)
        .where(CalendarEventMap.link_id.in_(link_ids))
        .values(state="delete_remote")
    )
    await db.execute(update(TripCalendarLink).where(*where).values(status="removing"))


async def disable(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> None:
    await mark_removing(db, trip_id, user_id)
    await db.commit()
