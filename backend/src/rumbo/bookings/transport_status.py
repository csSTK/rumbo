"""Live train status polling: which bookings are due, the upsert and the impact check.

Scope: only non-deleted `train` bookings with a train number, a start and an end place and a
start time, in Germany (provider `db`) or Switzerland (`sbb`), chosen by the start place's
country. Other types and countries have no adapter yet and are skipped silently.

Cadence (DATA_MODEL): nothing earlier than 48 h before departure, every 3 h from 48 h before,
every 30 min from 24 h before, every 5 min from 3 h before, nothing after the train arrived
(status `arrived`, or arrival + grace has passed). Due-ness comes from
`transport_status.fetched_at`; the job runs every 5 min, so a small slack keeps a 5-min
interval from skipping every other run.

Transactions: the caller's session (the runner's) only holds the job's advisory lock; this
module takes a sessionmaker. One short read session finds the candidates and is closed, the
provider is called outside any transaction, and each booking then gets its own short
transaction (reload, upsert, impact check, notifications, commit). A failure rolls back only
that booking and the run continues, so rows and notifications are visible at once and no
transaction is held open across network calls. A rate limit stops that provider for the rest of
the run. Off, not-found and failure results leave the stored row untouched (and create none):
the last known status stays visible; the booking is retried on the next run.

Notifications go to all trip members. Delay: from DELAY_NOTIFY_MINUTES, again only when it grows
by DELAY_STEP_MINUTES over the last notified value (`notified_delay_minutes`; dropping below the
threshold resets it). Cancelled: once (`notified_status`). Platform change: once per new
departure platform (compared with the stored row). Connection at risk: when the next booking of
the trip (starting after this one's scheduled arrival) can no longer be reached with
MIN_TRANSFER_MINUTES of slack and it was reachable on the previous poll (a first poll counts the
timetable as the previous state, so an on-time train with a short planned transfer sends nothing).
Only transport bookings (flight, train, bus, ferry) are connections. The same holds for the
next stop with a planned arrival on the arrival day of the day plan (label = stop name): its
dated time is the day's date (trip start + day position) plus the planned time in the stop
place's timezone.
"""

import logging
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.bookings.models import Booking, TransportStatus
from rumbo.bookings.transport_windows import TRANSPORT_TYPES
from rumbo.integrations.transport import (
    TrainQuery,
    TransportRateLimited,
    TransportStatusSource,
)
from rumbo.integrations.transport import TransportStatus as Fetched
from rumbo.integrations.transport.base import split_train_number
from rumbo.notifications.service import create_notification
from rumbo.trips.models import Day, Place, Stop, Trip, TripMember

logger = logging.getLogger(__name__)

DELAY_NOTIFY_MINUTES = 10
DELAY_STEP_MINUTES = 10
MIN_TRANSFER_MINUTES = 10

POLL_START = timedelta(hours=48)
MEDIUM_START = timedelta(hours=24)
FAST_START = timedelta(hours=3)
FAR_INTERVAL = timedelta(hours=3)
SLOW_INTERVAL = timedelta(minutes=30)
FAST_INTERVAL = timedelta(minutes=5)
SLACK = timedelta(seconds=60)
# An unchanged poll rewrites the synced row (fetched_at, so every client re-pulls it) at most this
# often; the badge's 'Updated' time is therefore at most this stale while nothing changes.
FRESHNESS_THROTTLE = timedelta(minutes=15)
ARRIVAL_GRACE = timedelta(minutes=30)
# A booking without an end time is treated as running this long.
DEFAULT_DURATION = timedelta(hours=12)

PROVIDER_BY_COUNTRY = {"DE": "db", "CH": "sbb"}


@dataclass
class _Candidate:
    booking: Booking
    train_number: str
    provider: str
    origin: Place
    destination: Place
    row: TransportStatus | None


async def poll_transport_status(
    maker: async_sessionmaker[AsyncSession],
    now: datetime,
    sources: Mapping[str, TransportStatusSource],
) -> int:
    """Poll every due booking. Returns the number of rows created or updated."""
    async with maker() as read_session:
        candidates = await _candidates(read_session, now)
    limited: set[str] = set()
    updated = 0
    for cand in candidates:
        if cand.provider in limited or not _due(cand, now):
            continue
        source = sources.get(cand.provider)
        if source is None:
            continue
        result = await source.fetch(_query(cand))
        if isinstance(result, TransportRateLimited):
            limited.add(cand.provider)
            logger.warning(
                "transport provider %s rate limited (retry_after=%s); pausing it this run",
                cand.provider,
                result.retry_after_s,
            )
            continue
        if not isinstance(result, Fetched):
            continue  # off / not found / failure: keep the last known row
        try:
            async with maker() as session, session.begin():
                if await _apply(session, cand, result, now):
                    updated += 1
        except Exception:
            logger.exception("transport status update failed for booking %s", cand.booking.id)
    return updated


async def _candidates(session: AsyncSession, now: datetime) -> list[_Candidate]:
    rows = (
        await session.execute(
            select(Booking)
            .join(Trip, Trip.id == Booking.trip_id)
            .where(
                Trip.deleted_at.is_(None),
                Booking.deleted_at.is_(None),
                Booking.type == "train",
                Booking.starts_at.is_not(None),
                Booking.starts_at <= now + POLL_START,
                Booking.starts_at >= now - timedelta(days=2),
                Booking.start_place_id.is_not(None),
                Booking.end_place_id.is_not(None),
            )
            .order_by(Booking.starts_at, Booking.id)
        )
    ).scalars()
    out: list[_Candidate] = []
    for booking in rows:
        number = booking.details.get("train_number")
        if not isinstance(number, str) or split_train_number(number) is None:
            continue
        origin = await session.get(Place, booking.start_place_id)
        destination = await session.get(Place, booking.end_place_id)
        if origin is None or destination is None:
            continue
        provider = PROVIDER_BY_COUNTRY.get(origin.country_code.upper())
        if provider is None:
            continue
        row = await session.scalar(
            select(TransportStatus).where(
                TransportStatus.booking_id == booking.id, TransportStatus.deleted_at.is_(None)
            )
        )
        out.append(_Candidate(booking, number.strip(), provider, origin, destination, row))
    return out


def _arrival(cand: _Candidate) -> datetime | None:
    row = cand.row
    if row is not None and (row.expected_arrival or row.scheduled_arrival):
        return row.expected_arrival or row.scheduled_arrival
    if cand.booking.ends_at is not None:
        return cand.booking.ends_at
    return cand.booking.starts_at + DEFAULT_DURATION if cand.booking.starts_at else None


def _due(cand: _Candidate, now: datetime) -> bool:
    start = cand.booking.starts_at
    if start is None or now < start - POLL_START:
        return False
    if cand.row is not None and cand.row.status == "arrived":
        return False
    arrival = _arrival(cand)
    if arrival is not None and now > arrival + ARRIVAL_GRACE:
        return False
    if cand.row is None:
        return True
    if now >= start - FAST_START:
        interval = FAST_INTERVAL
    elif now >= start - MEDIUM_START:
        interval = SLOW_INTERVAL
    else:
        interval = FAR_INTERVAL
    last = cand.row.checked_at or cand.row.fetched_at
    return now - last >= interval - SLACK


def _tz(place: Place) -> ZoneInfo:
    try:
        return ZoneInfo(place.timezone)
    except ZoneInfoNotFoundError, ValueError:
        return ZoneInfo("UTC")


def _query(cand: _Candidate) -> TrainQuery:
    start = cand.booking.starts_at
    if start is None:  # candidates always have a start; narrows the type
        raise ValueError("booking without start")
    return TrainQuery(
        train_number=cand.train_number,
        service_date=start.astimezone(_tz(cand.origin)).date(),
        origin_name=cand.origin.name,
        destination_name=cand.destination.name,
        scheduled_departure=start,
        scheduled_arrival=cand.booking.ends_at,
    )


def _scheduled_arrival(r: Fetched, row: TransportStatus, booking: Booking) -> datetime | None:
    """First-poll baseline: the timetable counts as the previous state."""
    return r.scheduled_arrival or row.scheduled_arrival or booking.ends_at


def _expected_arrival(r: Fetched) -> datetime | None:
    if r.expected_arrival is not None:
        return r.expected_arrival
    if r.scheduled_arrival is not None:
        return r.scheduled_arrival + timedelta(minutes=r.delay_minutes or 0)
    return None


async def _apply(session: AsyncSession, cand: _Candidate, r: Fetched, now: datetime) -> bool:
    # Reload inside this transaction: the candidate was read before the provider call. The row
    # lock serialises with update_booking; an edit of the train, time or places since the read
    # makes the fetched status describe another train, so nothing is written.
    booking = await session.scalar(
        select(Booking)
        .where(Booking.id == cand.booking.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if booking is None or booking.deleted_at is not None:
        return False
    number = booking.details.get("train_number")
    if (
        not isinstance(number, str)
        or number.strip() != cand.train_number
        or booking.starts_at != cand.booking.starts_at
        or booking.start_place_id != cand.booking.start_place_id
        or booking.end_place_id != cand.booking.end_place_id
    ):
        return False
    trip = await session.get(Trip, booking.trip_id)
    if trip is None or trip.deleted_at is not None:
        return False
    row = await session.scalar(
        select(TransportStatus).where(TransportStatus.booking_id == booking.id)
    )
    # A reset row (soft-deleted when the train, time or places changed) is brought back as a new
    # row for the edited train: the booking_id is unique, so it is revived, not replaced.
    revived = row is not None and row.deleted_at is not None
    cand = _Candidate(
        booking,
        cand.train_number,
        cand.provider,
        cand.origin,
        cand.destination,
        None if revived else row,
    )
    prev = None
    created = row is None or revived
    if row is None or revived:
        start = booking.starts_at
        if start is None:
            raise ValueError("booking without start")
        parts = split_train_number(cand.train_number)
        service_date = start.astimezone(_tz(cand.origin)).date()
        if row is None:
            row = TransportStatus(
                booking_id=booking.id,
                trip_id=booking.trip_id,
                service_date=service_date,
                status=r.status,
                provider=r.provider,
                fetched_at=now,
            )
            session.add(row)
        else:
            row.service_date = service_date
            row.notified_status = None
            row.notified_delay_minutes = None
            row.deleted_at = None
        row.carrier_code = parts[0] if parts else None
        row.service_number = parts[1] if parts else None
    else:
        prev = _Prev(row.departure_platform, row.expected_arrival)
    synced = {
        "status": r.status,
        "provider": r.provider,
        "scheduled_departure": r.scheduled_departure,
        "expected_departure": r.expected_departure,
        "scheduled_arrival": r.scheduled_arrival,
        "expected_arrival": r.expected_arrival,
        "departure_platform": r.departure_platform,
        "arrival_platform": r.arrival_platform,
        "delay_minutes": r.delay_minutes,
    }
    changed = created or any(getattr(row, k) != v for k, v in synced.items())
    stale = created or now - row.fetched_at >= FRESHNESS_THROTTLE
    if changed or stale:
        # Only a real change (or an old freshness time) touches the synced row.
        for k, v in synced.items():
            if getattr(row, k) != v:
                setattr(row, k, v)
        row.fetched_at = now
        row.checked_at = now
    else:
        # Unchanged: pacing only, as a Core update that bumps neither version nor updated_at.
        await session.execute(
            update(TransportStatus)
            .where(TransportStatus.id == row.id)
            .values(checked_at=now, updated_at=TransportStatus.updated_at)
        )

    events = await _events(session, cand, r, row, prev)
    if events:
        members = (
            await session.scalars(
                select(TripMember.user_id).where(TripMember.trip_id == booking.trip_id)
            )
        ).all()
        title = trip.title
        for kind, label, minutes, target in events:
            payload: dict[str, object] = {
                "label": label,
                "trip": title,
                "url": f"/trips/{booking.trip_id}/bookings/{target}",
            }
            if minutes is not None:
                payload["minutes"] = minutes
            # Stale once the train has left (connection at risk: once it has arrived).
            over = (
                (
                    (r.expected_arrival or r.scheduled_arrival)
                    if kind == "connection_at_risk"
                    else None
                )
                or r.expected_departure
                or r.scheduled_departure
                or booking.starts_at
            )
            if over is not None:
                payload["expires_at"] = over.isoformat()
            for user_id in members:
                create_notification(session, user_id, kind, booking.trip_id, payload)
    await session.flush()
    return True


async def reset_status(session: AsyncSession, booking_id: uuid.UUID) -> None:
    """Drop a booking's live status because its train, time or places changed: the row is
    soft-deleted (version bump), so the deletion reaches clients over sync. The next poll
    revives it for the new train with fresh notification state."""
    await session.execute(
        update(TransportStatus)
        .where(TransportStatus.booking_id == booking_id, TransportStatus.deleted_at.is_(None))
        .values(
            deleted_at=func.now(),
            updated_at=func.now(),
            version=TransportStatus.version + 1,
        )
        .execution_options(synchronize_session=False)
    )


@dataclass
class _Prev:
    departure_platform: str | None
    expected_arrival: datetime | None


Event = tuple[str, str, int | None, uuid.UUID]  # kind, label, minutes, booking id for the link


async def _events(
    session: AsyncSession,
    cand: _Candidate,
    r: Fetched,
    row: TransportStatus,
    prev: _Prev | None,
) -> list[Event]:
    booking = cand.booking
    label = cand.train_number
    events: list[Event] = []

    # Cancelled: once.
    if r.status == "cancelled":
        if row.notified_status != "cancelled":
            events.append(("transport_cancelled", label, None, booking.id))
            row.notified_status = "cancelled"
    elif row.notified_status == "cancelled":
        row.notified_status = r.status  # recovered: a new cancellation is announced again

    # Delay: threshold, then growth steps; below the threshold resets.
    delay = r.delay_minutes or 0
    if r.status != "cancelled":
        if delay >= DELAY_NOTIFY_MINUTES:
            last = row.notified_delay_minutes
            if last is None or delay - last >= DELAY_STEP_MINUTES:
                events.append(("transport_delay", label, delay, booking.id))
                row.notified_delay_minutes = delay
        elif row.notified_delay_minutes is not None:
            row.notified_delay_minutes = None  # (assigning an equal value would bump the version)

    # Platform change: once per new departure platform.
    if (
        r.departure_platform_changed
        and r.departure_platform is not None
        and (prev is None or prev.departure_platform != r.departure_platform)
    ):
        events.append(("platform_change", label, None, booking.id))

    # Connection at risk.
    if r.status != "cancelled":
        nxt = await _next_booking(session, booking, row)
        if nxt is not None and nxt.starts_at is not None:
            deadline = nxt.starts_at - timedelta(minutes=MIN_TRANSFER_MINUTES)
            now_expected = _expected_arrival(r)
            was = prev.expected_arrival if prev else _scheduled_arrival(r, row, booking)
            at_risk = now_expected is not None and now_expected > deadline
            was_at_risk = was is not None and was > deadline
            if at_risk and not was_at_risk:
                events.append(("connection_at_risk", _name(nxt), None, nxt.id))
        stop = await _next_stop(session, booking, row)
        if stop is not None:
            stop_name, stop_at = stop
            deadline = stop_at - timedelta(minutes=MIN_TRANSFER_MINUTES)
            now_expected = _expected_arrival(r)
            was = prev.expected_arrival if prev else _scheduled_arrival(r, row, booking)
            at_risk = now_expected is not None and now_expected > deadline
            was_at_risk = was is not None and was > deadline
            if at_risk and not was_at_risk:
                events.append(("connection_at_risk", stop_name, None, booking.id))
    return events


async def _next_stop(
    session: AsyncSession, booking: Booking, row: TransportStatus
) -> tuple[str, datetime] | None:
    """The first planned stop after the scheduled arrival on the arrival day: name, dated time."""
    scheduled = row.scheduled_arrival or booking.ends_at
    if scheduled is None:
        return None
    trip = await session.get(Trip, booking.trip_id)
    destination = await session.get(Place, booking.end_place_id) if booking.end_place_id else None
    if trip is None or trip.start_date is None or destination is None:
        return None
    arrival_date = scheduled.astimezone(_tz(destination)).date()
    position = (arrival_date - trip.start_date).days
    if position < 0:
        return None
    rows = (
        await session.execute(
            select(Stop.planned_arrival, Place)
            .join(Day, Day.id == Stop.day_id)
            .join(Place, Place.id == Stop.place_id)
            .where(
                Day.trip_id == booking.trip_id,
                Day.position == position,
                Day.deleted_at.is_(None),
                Stop.deleted_at.is_(None),
                Stop.planned_arrival.is_not(None),
            )
        )
    ).all()
    best: tuple[str, datetime] | None = None
    for planned, place in rows:
        if planned is None:
            continue
        at = datetime.combine(arrival_date, planned, tzinfo=_tz(place))
        if at > scheduled and (best is None or at < best[1]):
            best = (place.name, at)
    return best


async def _next_booking(
    session: AsyncSession, booking: Booking, row: TransportStatus
) -> Booking | None:
    scheduled = row.scheduled_arrival or booking.ends_at
    if scheduled is None:
        return None
    return await session.scalar(
        select(Booking)
        .where(
            Booking.trip_id == booking.trip_id,
            Booking.deleted_at.is_(None),
            Booking.id != booking.id,
            Booking.type.in_(TRANSPORT_TYPES),
            Booking.starts_at.is_not(None),
            Booking.starts_at > scheduled,
        )
        .order_by(Booking.starts_at, Booking.id)
        .limit(1)
    )


def _name(b: Booking) -> str:
    number = b.details.get("train_number")
    if isinstance(number, str) and number.strip():
        return number.strip()
    return b.provider or b.type
