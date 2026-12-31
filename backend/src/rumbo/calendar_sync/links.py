"""Per-trip calendar links: one member's external calendar a trip is pushed to.

Only the caller's own link is ever read or changed. Disabling, leaving the trip, being removed
and deleting the trip never delete remote events here: the link goes to `removing` and its
event map rows to `delete_remote`, and the push job deletes the events and then the link.
"""

import uuid
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from fastapi import status
from sqlalchemy import and_, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking
from rumbo.calendar_sync import service
from rumbo.calendar_sync.accounts import CalendarProviders
from rumbo.calendar_sync.models import CalendarAccount, CalendarEventMap, TripCalendarLink
from rumbo.calendar_sync.schemas import CalendarInfoOut, CalendarItemOut, CalendarLinkOut
from rumbo.common.errors import CodedHTTPException
from rumbo.trips import itinerary_service
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day, Place, Stop, Trip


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
        error=link.error_code,
    )


async def get_link(
    db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID
) -> TripCalendarLink | None:
    return await db.scalar(
        select(TripCalendarLink).where(
            TripCalendarLink.trip_id == trip_id, TripCalendarLink.user_id == user_id
        )
    )


def _confirm_existing(link: TripCalendarLink, chosen: CalendarInfoOut) -> None:
    if link.status == "removing":
        raise CodedHTTPException(
            status.HTTP_409_CONFLICT,
            "calendar_link_removing",
            "The previous calendar link is still being removed",
        )
    if link.calendar_id != chosen.id:
        # The events already created would stay behind in the old calendar.
        raise CodedHTTPException(
            status.HTTP_409_CONFLICT,
            "calendar_change_requires_disable",
            "Turn the sync off before choosing another calendar",
        )
    link.calendar_name = chosen.name
    # Confirming the same calendar again is "try again now": the next run is not held back.
    link.next_allowed_at = None
    link.failure_count = None


async def _refuse_if_calendar_taken(
    db: AsyncSession,
    trip_id: uuid.UUID,
    user_id: uuid.UUID,
    provider: str,
    calendar_id: str,
) -> None:
    """Refuse a calendar another member's link already receives this trip into (409).

    "Same calendar" means same account provider and same `calendar_id`: the Google calendar id,
    or for CalDAV the collection URL, which already contains the server host, so ids of different
    servers cannot collide. Links being removed count too: their events are still in the calendar
    until the push job deleted them. Two links on one calendar would adopt and delete each
    other's events (the remote event id carries no link or member).
    """
    taken = await db.scalar(
        select(TripCalendarLink.id)
        .join(CalendarAccount, CalendarAccount.id == TripCalendarLink.account_id)
        .where(
            TripCalendarLink.trip_id == trip_id,
            TripCalendarLink.user_id != user_id,
            TripCalendarLink.calendar_id == calendar_id,
            CalendarAccount.provider == provider,
        )
        .limit(1)
    )
    if taken is not None:
        raise CodedHTTPException(
            status.HTTP_409_CONFLICT,
            "calendar_already_linked",
            "This calendar already receives this trip through another member",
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
    await _refuse_if_calendar_taken(db, trip_id, user_id, account.provider, chosen.id)
    if link is None:
        link = TripCalendarLink(
            trip_id=trip_id,
            user_id=user_id,
            account_id=account.id,
            calendar_id=chosen.id,
            calendar_name=chosen.name,
        )
        try:
            async with db.begin_nested():
                db.add(link)
        except IntegrityError:
            # A concurrent first PUT of the same member won the unique (trip, user) key: confirm
            # its row like any existing link instead of failing.
            link = await get_link(db, trip_id, user_id)
            if link is None:
                raise
            _confirm_existing(link, chosen)
    else:
        _confirm_existing(link, chosen)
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


# -- Pending items from the pull job -----------------------------------------------------------

NOTE_AGE = timedelta(days=7)


async def own_link(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> TripCalendarLink:
    """The caller's active link of the trip, else 404 (no link, or a link being removed)."""
    link = await get_link(db, trip_id, user_id)
    if link is None or link.status != "active":
        raise CodedHTTPException(
            status.HTTP_404_NOT_FOUND, "calendar_link_not_found", "No calendar link"
        )
    return link


async def _item_row(
    db: AsyncSession, link: TripCalendarLink, item_id: uuid.UUID
) -> CalendarEventMap:
    row = await db.scalar(
        select(CalendarEventMap).where(
            CalendarEventMap.id == item_id, CalendarEventMap.link_id == link.id
        )
    )
    if row is None:
        raise CodedHTTPException(
            status.HTTP_404_NOT_FOUND, "calendar_item_not_found", "No such calendar item"
        )
    return row


async def _departure_day(
    db: AsyncSession, trip_id: uuid.UUID, starts_at: datetime | None, zone: str | None
) -> uuid.UUID | None:
    """The trip day of a booking's departure date in its zone; the first day without a match."""
    first_date = await db.scalar(select(Trip.start_date).where(Trip.id == trip_id))
    days = (
        await db.execute(
            select(Day.id, Day.position)
            .where(Day.trip_id == trip_id, Day.deleted_at.is_(None))
            .order_by(Day.position)
        )
    ).all()
    if not days:
        return None
    if first_date is None or starts_at is None:
        return days[0][0]
    try:
        tz = ZoneInfo(zone) if zone else None
    except KeyError, ValueError, OSError:
        tz = None
    local = (starts_at.astimezone(tz) if tz else starts_at).date()
    offset = (local - first_date).days
    for day_id, position in days:
        if position == offset:
            return day_id
    return days[0][0]


async def list_items(
    db: AsyncSession, link: TripCalendarLink, now: datetime
) -> list[CalendarItemOut]:
    rows = (
        await db.scalars(
            select(CalendarEventMap)
            .where(
                CalendarEventMap.link_id == link.id,
                or_(
                    CalendarEventMap.state == "pending_removal",
                    and_(
                        CalendarEventMap.note_code.is_not(None),
                        CalendarEventMap.note_at > now - NOTE_AGE,
                    ),
                ),
            )
            .order_by(CalendarEventMap.created_at, CalendarEventMap.id)
        )
    ).all()
    stop_ids = {r.subject_id for r in rows if r.subject_kind == "stop"}
    booking_ids = {r.subject_id for r in rows if r.subject_kind == "booking"}
    day_ids = {r.subject_id for r in rows if r.subject_kind == "day"}
    lodging_ids = {r.subject_id for r in rows if r.subject_kind.startswith("lodging")}
    booking_stop: dict[uuid.UUID, uuid.UUID | None] = {}
    booking_day: dict[uuid.UUID, uuid.UUID] = {}
    for b_id, b_stop, b_trip, b_start, b_tz, p_tz in await db.execute(
        select(
            Booking.id,
            Booking.stop_id,
            Booking.trip_id,
            Booking.starts_at,
            Booking.timezone,
            Place.timezone,
        )
        .outerjoin(Place, Place.id == Booking.start_place_id)
        .where(Booking.id.in_(booking_ids), Booking.deleted_at.is_(None))
    ):
        booking_stop[b_id] = b_stop
        if b_stop is None:
            day = await _departure_day(db, b_trip, b_start, p_tz or b_tz)
            if day is not None:
                booking_day[b_id] = day
    all_stops = stop_ids | {sid for sid in booking_stop.values() if sid is not None}
    stop_day = {
        sid: did
        for sid, did in await db.execute(
            select(Stop.id, Stop.day_id).where(Stop.id.in_(all_stops), Stop.deleted_at.is_(None))
        )
    }
    live_days = set(
        await db.scalars(select(Day.id).where(Day.id.in_(day_ids), Day.deleted_at.is_(None)))
    )
    lodging_day: dict[uuid.UUID, uuid.UUID] = {}
    for lid, did in await db.execute(
        select(Day.lodging_id, Day.id)
        .where(Day.lodging_id.in_(lodging_ids), Day.deleted_at.is_(None))
        .order_by(Day.position.desc())
    ):
        if lid is not None:
            lodging_day[lid] = did  # the earliest day wins
    out: list[CalendarItemOut] = []
    for r in rows:
        day_id: uuid.UUID | None = None
        stop_id = booking_id = None
        if r.subject_kind == "stop":
            day_id = stop_day.get(r.subject_id)
            stop_id = r.subject_id if day_id is not None else None
        elif r.subject_kind == "booking":
            if r.subject_id in booking_stop:
                booking_id = r.subject_id
                linked = booking_stop[r.subject_id]
                day_id = (
                    stop_day.get(linked) if linked is not None else booking_day.get(r.subject_id)
                )
        elif r.subject_kind == "day":
            day_id = r.subject_id if r.subject_id in live_days else None
        else:
            day_id = lodging_day.get(r.subject_id)
        out.append(
            CalendarItemOut(
                id=r.id,
                subject_kind=r.subject_kind,
                state=r.state,
                note_code=r.note_code,
                note_at=r.note_at,
                day_id=day_id,
                stop_id=stop_id,
                booking_id=booking_id,
            )
        )
    return out


async def confirm_removal(
    db: AsyncSession,
    access: TripAccess,
    link: TripCalendarLink,
    item_id: uuid.UUID,
) -> None:
    """Delete the stop of a pending removal through the normal delete path, as the caller."""
    row = await _item_row(db, link, item_id)
    if row.state != "pending_removal":
        raise CodedHTTPException(
            status.HTTP_409_CONFLICT, "not_pending_removal", "This item is not a pending removal"
        )
    stop = await db.get(Stop, row.subject_id)
    if stop is not None and stop.deleted_at is None:
        # Nothing to route: a delete only removes legs (stale-leg cleanup runs in the write).
        await itinerary_service.delete_stop(db, access, None, stop.id, commit=False)
    await db.delete(row)
    await db.commit()


async def keep_removal(db: AsyncSession, link: TripCalendarLink, item_id: uuid.UUID) -> None:
    """Keep the stop: the next push creates its event again."""
    row = await _item_row(db, link, item_id)
    if row.state != "pending_removal":
        raise CodedHTTPException(
            status.HTTP_409_CONFLICT, "not_pending_removal", "This item is not a pending removal"
        )
    row.state = "synced"
    row.remote_id = ""
    row.remote_etag = None
    row.content_hash = ""
    link.last_pushed_at = None
    await db.commit()


async def dismiss_note(db: AsyncSession, link: TripCalendarLink, item_id: uuid.UUID) -> None:
    row = await _item_row(db, link, item_id)
    row.note_code = None
    row.note_at = None
    await db.commit()
