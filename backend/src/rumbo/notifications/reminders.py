"""On-trip reminders: check-in, time to leave and lodging check-out.

Pure due-time helpers plus `create_due_reminders`, which the `on_trip_reminders` job calls
every 5 minutes with its own short transactions (one per subject, so one failing booking or
lodging never aborts the others).

Rules: `check_in` (flight and train) is due 24 h before `starts_at`; `time_to_leave` is due
`LEAVE_BUFFERS[type]` before it. A reminder exists while `due <= now < starts_at`. A lodging's
check-out is the day after its last live day (trip start date + max position + 1); it is due
at 08:00 local time of the lodging place and exists until 12:00 local. Idempotency: a ledger
row per (kind, subject, user, due_at) is inserted with ON CONFLICT DO NOTHING in the same
transaction as the notification, so a reminder is created once even if its notification is
deleted, and a moved `starts_at` (new `due_at`) creates exactly one new reminder.

Recipients: booking reminders go to the booking's travellers who are still trip members (no
traveller rows: every member); check-out goes to every member, viewers included. Skipped:
soft-deleted bookings, lodgings, days and trips, cancelled transport and bookings without a
start time. Logs carry ids only, never titles, emails or booking codes.
"""

import logging
import uuid
from collections.abc import Sequence
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.bookings.models import Booking, BookingTraveller, TransportStatus
from rumbo.notifications.models import ReminderLedger
from rumbo.notifications.service import create_notification
from rumbo.pois.place_names import place_name
from rumbo.trips.models import Day, Lodging, Place, Trip, TripMember

logger = logging.getLogger(__name__)

CHECK_IN_TYPES = frozenset({"flight", "train"})
CHECK_IN_LEAD = timedelta(hours=24)
LEAVE_BUFFERS: dict[str, timedelta] = {
    "flight": timedelta(hours=2),
    "train": timedelta(minutes=30),
    "bus": timedelta(minutes=30),
    "ferry": timedelta(hours=1),
}
CHECK_OUT_FROM = time(8, 0)
CHECK_OUT_UNTIL = time(12, 0)
# Bookings starting later than this have no reminder due yet (check-in lead plus slack).
BOOKING_WINDOW = timedelta(hours=25)


def zone_or_utc(name: str | None) -> ZoneInfo:
    if name:
        try:
            return ZoneInfo(name)
        except ZoneInfoNotFoundError, ValueError:
            pass
    return ZoneInfo("UTC")


def booking_due_times(booking_type: str, starts_at: datetime) -> list[tuple[str, datetime]]:
    """(kind, due) pairs of a booking, in time order."""
    out: list[tuple[str, datetime]] = []
    if booking_type in CHECK_IN_TYPES:
        out.append(("check_in", starts_at - CHECK_IN_LEAD))
    buffer = LEAVE_BUFFERS.get(booking_type)
    if buffer is not None:
        out.append(("time_to_leave", starts_at - buffer))
    return out


def is_due(due: datetime, until: datetime, now: datetime) -> bool:
    return due <= now < until


def check_out_date(trip_start: date, last_day_position: int) -> date:
    return trip_start + timedelta(days=last_day_position + 1)


def check_out_window(day: date, zone: ZoneInfo) -> tuple[datetime, datetime]:
    """The instants of 08:00 and 12:00 local time on `day` in `zone`."""
    return (
        datetime.combine(day, CHECK_OUT_FROM, tzinfo=zone),
        datetime.combine(day, CHECK_OUT_UNTIL, tzinfo=zone),
    )


def display_time(starts_at: datetime, booking_tz: str | None, place_tz: str | None) -> str:
    """'HH:MM' in the booking's zone, else the start place's zone, else UTC."""
    return starts_at.astimezone(zone_or_utc(booking_tz or place_tz)).strftime("%H:%M")


async def _members(session: AsyncSession, trip_id: uuid.UUID) -> list[uuid.UUID]:
    return list(
        (
            await session.scalars(
                select(TripMember.user_id)
                .where(TripMember.trip_id == trip_id)
                .order_by(TripMember.user_id)
            )
        ).all()
    )


async def _notify_once(
    session: AsyncSession,
    *,
    kind: str,
    subject_id: uuid.UUID,
    trip_id: uuid.UUID,
    due_at: datetime,
    recipients: Sequence[uuid.UUID],
    payload: dict[str, str],
    place: Place | None = None,
) -> int:
    """Ledger row then notification per recipient; returns the number of notifications.
    With `place`, each recipient's payload names it in their own language (an unnamed place
    by its category)."""
    created = 0
    locales = dict(
        (
            await session.execute(select(User.id, User.locale).where(User.id.in_(list(recipients))))
        ).all()
    )
    for user_id in recipients:
        inserted = await session.scalar(
            pg_insert(ReminderLedger)
            .values(
                id=uuid.uuid4(),
                kind=kind,
                subject_id=subject_id,
                user_id=user_id,
                trip_id=trip_id,
                due_at=due_at,
            )
            .on_conflict_do_nothing(constraint="uq_reminder_ledger_reminder")
            .returning(ReminderLedger.id)
        )
        if inserted is None:
            continue
        own = dict(payload)
        if place is not None:
            own["place"] = place_name(place, locales.get(user_id))
        create_notification(session, user_id, kind, trip_id, own)
        created += 1
    return created


async def _booking_reminders(
    maker: async_sessionmaker[AsyncSession], booking_id: uuid.UUID, now: datetime
) -> int:
    async with maker() as session:
        row = (
            await session.execute(
                select(Booking, Trip.title, Place)
                .join(Trip, Trip.id == Booking.trip_id)
                .outerjoin(Place, Place.id == Booking.start_place_id)
                .where(Booking.id == booking_id, Booking.deleted_at.is_(None))
                .where(Trip.deleted_at.is_(None))
            )
        ).one_or_none()
        if row is None:
            return 0
        booking, trip_title, place = row
        place_tz = place.timezone if place else None
        starts_at = booking.starts_at
        if starts_at is None or starts_at <= now:
            return 0
        cancelled = await session.scalar(
            select(TransportStatus.id).where(
                TransportStatus.booking_id == booking.id,
                TransportStatus.deleted_at.is_(None),
                TransportStatus.status == "cancelled",
            )
        )
        if cancelled is not None:
            return 0
        due = [(k, d) for k, d in booking_due_times(booking.type, starts_at) if d <= now]
        if not due:
            return 0
        members = await _members(session, booking.trip_id)
        travellers = set(
            (
                await session.scalars(
                    select(BookingTraveller.user_id).where(
                        BookingTraveller.booking_id == booking.id
                    )
                )
            ).all()
        )
        recipients = [u for u in members if u in travellers] if travellers else members
        payload = {
            "trip": trip_title,
            "mode": booking.type,
            "time": display_time(starts_at, booking.timezone, place_tz),
            "place": "",
            "url": f"/trips/{booking.trip_id}/today",
            # Pointless once the booking has started: a late push is skipped, not sent.
            "expires_at": starts_at.isoformat(),
        }
        created = 0
        for kind, due_at in due:
            created += await _notify_once(
                session,
                kind=kind,
                subject_id=booking.id,
                trip_id=booking.trip_id,
                due_at=due_at,
                recipients=recipients,
                payload=payload,
                place=place,
            )
        await session.commit()
        return created


async def _lodging_reminders(
    maker: async_sessionmaker[AsyncSession],
    lodging_id: uuid.UUID,
    trip_id: uuid.UUID,
    trip_title: str,
    trip_start: date,
    last_position: int,
    place: Place,
    now: datetime,
) -> int:
    zone = zone_or_utc(place.timezone)
    day = check_out_date(trip_start, last_position)
    due_at, until = check_out_window(day, zone)
    if not is_due(due_at, until, now):
        return 0
    async with maker() as session:
        # Re-check inside the transaction: the lodging may have been deleted meanwhile.
        alive = await session.scalar(
            select(Lodging.id).where(Lodging.id == lodging_id, Lodging.deleted_at.is_(None))
        )
        if alive is None:
            return 0
        created = await _notify_once(
            session,
            kind="lodging_check_out",
            subject_id=lodging_id,
            trip_id=trip_id,
            due_at=due_at,
            recipients=await _members(session, trip_id),
            payload={
                "trip": trip_title,
                "place": "",
                "url": f"/trips/{trip_id}/today",
                "expires_at": until.isoformat(),
            },
            place=place,
        )
        await session.commit()
        return created


async def create_due_reminders(maker: async_sessionmaker[AsyncSession], now: datetime) -> int:
    """Create every reminder that is due at `now`; returns the number of notifications."""
    async with maker() as session:
        booking_ids = list(
            (
                await session.scalars(
                    select(Booking.id)
                    .join(Trip, Trip.id == Booking.trip_id)
                    .where(
                        Booking.deleted_at.is_(None),
                        Trip.deleted_at.is_(None),
                        Booking.type.in_(LEAVE_BUFFERS),
                        Booking.starts_at > now,
                        Booking.starts_at <= now + BOOKING_WINDOW,
                    )
                )
            ).all()
        )
        # Trips in progress or about to start; the check-out date is at most one day after the
        # last trip day and the local date differs from the UTC date by at most one day.
        today = now.date()
        lodging_rows = (
            await session.execute(
                select(
                    Lodging.id,
                    Trip.id,
                    Trip.title,
                    Trip.start_date,
                    func.max(Day.position),
                    Place,
                )
                .join(Trip, Trip.id == Lodging.trip_id)
                .join(Place, Place.id == Lodging.place_id)
                .join(Day, (Day.lodging_id == Lodging.id) & Day.deleted_at.is_(None))
                .where(
                    Lodging.deleted_at.is_(None),
                    Trip.deleted_at.is_(None),
                    Trip.start_date.is_not(None),
                    Trip.start_date <= today + timedelta(days=2),
                    (Trip.end_date.is_(None)) | (Trip.end_date >= today - timedelta(days=3)),
                )
                .group_by(Lodging.id, Trip.id, Place.id)
            )
        ).all()
    total = 0
    for booking_id in booking_ids:
        try:
            total += await _booking_reminders(maker, booking_id, now)
        except Exception:
            logger.exception("booking reminder failed for booking %s", booking_id)
    for lodging_id, trip_id, title, start, last_pos, place in lodging_rows:
        if start is None:
            continue
        try:
            total += await _lodging_reminders(
                maker, lodging_id, trip_id, title, start, last_pos, place, now
            )
        except Exception:
            logger.exception("check-out reminder failed for lodging %s", lodging_id)
    return total
