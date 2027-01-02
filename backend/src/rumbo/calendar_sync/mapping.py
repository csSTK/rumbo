"""Maps one trip to the calendar events one member's link should hold. Pure: no database, no
clock, so identical input gives identical output.

Allow-list: the input types below carry only what may leave Rumbo (titles, place names and
addresses, times, zones, booking type, provider, flight/train/line number). Confirmation codes,
prices, travellers, notes (also private notes), attachments, journal, wishlist and packing
items are not in the
input, so they cannot reach an event. Untimed stops get no event.

Subjects: one all-day event per dated day (`day:<id>`), a timed stop with a planned arrival
(`stop:<id>`), flight/train/bus/ferry bookings (`booking:<id>`) and, per lodging, a check-in on
its first night's date (`lodging_in:<id>`) and a check-out on the day after its last night
(`lodging_out:<id>`). All trip bookings sync regardless of their travellers, as in the feed.
Without a trip start date there are no events (days have no dates).

Time rules:
- A day's date is the trip start date plus its index among the live days (as in the feed).
- A stop's zone is its place's zone, else the day's zone, else UTC. The day's zone is that of
  its first stop of any kind (timed or not, as `bookings/transport_days.py`; an invalid zone
  there gives UTC, no further fallback).
  Start = day date + planned_arrival in the stop's zone; a wall time inside a DST gap resolves
  with the pre-gap offset (zoneinfo fold=0), an ambiguous one picks the first
  occurrence. End = start + duration_minutes (absolute time), else planned_departure (the next
  day when earlier than the start) when later than the start, else one hour.
- A booking departs in its start place's zone (else the booking's own zone, else the day zone
  by the UTC date of the departure, else UTC) and arrives in its end place's zone (else the
  start zone); `end_tz` is set only when it differs. No end, or an end not after the start,
  gives one hour.
- Lodging check-in/out use the linked booking's starts_at / ends_at (one hour long) when they
  fall on the lodging's own date in the lodging place's zone, else the event is all-day.
"""

import hashlib
import json
import uuid
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from rumbo.calendar_feeds.ics import transport_title
from rumbo.calendar_sync.texts import booking_type_label, text
from rumbo.integrations.calendar.base import CalendarEvent

SubjectKind = Literal["day", "stop", "booking", "lodging_in", "lodging_out"]
TRANSPORT_TYPES = ("flight", "train", "bus", "ferry")
DEFAULT_DURATION = timedelta(hours=1)
_UTC = ZoneInfo("UTC")


@dataclass(frozen=True)
class SyncStop:
    id: uuid.UUID
    day_id: uuid.UUID
    position: int
    place_name: str
    place_address: str | None
    place_zone: str | None
    planned_arrival: time | None
    planned_departure: time | None
    duration_minutes: int | None
    version: int


@dataclass(frozen=True)
class SyncDay:
    id: uuid.UUID
    position: int
    title: str | None
    first_stop_zone: str | None  # zone of the day's first stop of any kind (None: no stop)
    version: int


@dataclass(frozen=True)
class SyncLodging:
    id: uuid.UUID
    place_name: str
    place_address: str | None
    place_zone: str | None
    day_ids: list[uuid.UUID]
    booking_starts_at: datetime | None
    booking_ends_at: datetime | None
    version: int


@dataclass(frozen=True)
class SyncBooking:
    id: uuid.UUID
    type: str
    provider: str | None
    starts_at: datetime | None
    ends_at: datetime | None
    start_place_name: str | None
    start_zone: str | None
    end_zone: str | None
    booking_zone: str | None
    version: int
    # Transport only: the flight/train/line/route number and the To place name (the From name is
    # `start_place_name`). Nothing else of the booking's details.
    number: str | None = None
    end_place_name: str | None = None


@dataclass(frozen=True)
class SyncContent:
    start_date: date | None
    locale: str = "en"
    days: list[SyncDay] = field(default_factory=list)
    stops: list[SyncStop] = field(default_factory=list)
    lodgings: list[SyncLodging] = field(default_factory=list)
    bookings: list[SyncBooking] = field(default_factory=list)


@dataclass(frozen=True)
class DesiredEvent:
    """One event plus what push and pull need: the map row key and echo-guard values."""

    event: CalendarEvent
    subject_kind: SubjectKind
    subject_id: uuid.UUID
    content_hash: str
    version: int

    @property
    def rumbo_id(self) -> str:
        return f"{self.subject_kind}:{self.subject_id}"


def _zone(name: str | None) -> ZoneInfo | None:
    if not name:
        return None
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError, ValueError, OSError:
        return None


def content_hash(event: CalendarEvent) -> str:
    """Hash of everything the event writes to the calendar (not its remote ids or etag)."""
    payload = [
        event.title,
        event.start.isoformat(),
        event.end.isoformat(),
        event.tz,
        event.end_tz,
        event.description,
        event.location,
    ]
    return hashlib.sha256(json.dumps(payload, ensure_ascii=False).encode()).hexdigest()


def _location(name: str | None, address: str | None) -> str | None:
    parts = [p.strip() for p in (name, address) if p and p.strip()]
    return ", ".join(parts) or None


def _make(kind: SubjectKind, subject_id: uuid.UUID, version: int, **fields: object) -> DesiredEvent:
    event = CalendarEvent(rumbo_id=f"{kind}:{subject_id}", **fields)  # type: ignore[arg-type]
    return DesiredEvent(event, kind, subject_id, content_hash(event), version)


def _local(day: date, at: time, zone: ZoneInfo) -> datetime:
    wall = datetime.combine(day, at.replace(tzinfo=None), tzinfo=zone)
    return wall.astimezone(_UTC).astimezone(zone)  # normalises a DST-gap time


def _stop_event(stop: SyncStop, day_date: date, day_zone: ZoneInfo) -> DesiredEvent | None:
    if stop.planned_arrival is None:
        return None
    zone = _zone(stop.place_zone) or day_zone
    start = _local(day_date, stop.planned_arrival, zone)
    end = start + DEFAULT_DURATION
    if stop.duration_minutes and stop.duration_minutes > 0:
        end = (start.astimezone(_UTC) + timedelta(minutes=stop.duration_minutes)).astimezone(zone)
    elif stop.planned_departure is not None:
        leave = _local(day_date, stop.planned_departure, zone)
        if leave < start:
            leave += timedelta(days=1)  # a departure before the arrival ends the next day
        if leave > start:
            end = leave
    return _make(
        "stop",
        stop.id,
        stop.version,
        title=stop.place_name,
        start=start,
        end=end,
        location=_location(stop.place_name, stop.place_address),
        tz=zone.key,
    )


def _booking_event(
    b: SyncBooking, start_date: date, day_zones: dict[int, str], loc: str
) -> DesiredEvent | None:
    if b.type not in TRANSPORT_TYPES or b.starts_at is None or b.starts_at.tzinfo is None:
        return None
    start_zone = _zone(b.start_zone) or _zone(b.booking_zone)
    if start_zone is None:
        position = (b.starts_at.astimezone(_UTC).date() - start_date).days
        start_zone = _zone(day_zones.get(position)) or _UTC
    end_zone = _zone(b.end_zone) or start_zone
    start = b.starts_at.astimezone(start_zone)
    ends_at = b.ends_at if b.ends_at and b.ends_at > b.starts_at else b.starts_at + DEFAULT_DURATION
    end = ends_at.astimezone(end_zone)
    label = booking_type_label(loc, b.type)
    if b.start_place_name and b.end_place_name:
        title = transport_title(b.number, b.start_place_name, b.end_place_name)
    elif b.provider:
        title = text(loc, "booking", type=label, provider=b.provider)
    else:
        title = label
    return _make(
        "booking",
        b.id,
        b.version,
        title=title,
        start=start,
        end=end,
        location=_location(b.start_place_name, None),
        tz=start_zone.key,
        end_tz=end_zone.key if end_zone.key != start_zone.key else None,
    )


def _lodging_events(
    lodging: SyncLodging, first_date: date, last_date: date, day_zone: ZoneInfo, loc: str
) -> list[DesiredEvent]:
    zone = _zone(lodging.place_zone) or day_zone
    location = _location(lodging.place_name, lodging.place_address)
    out: list[DesiredEvent] = []
    checkout_date = last_date + timedelta(days=1)
    for kind, key, day, moment in (
        ("lodging_in", "check_in", first_date, lodging.booking_starts_at),
        ("lodging_out", "check_out", checkout_date, lodging.booking_ends_at),
    ):
        title = text(loc, key, place=lodging.place_name)
        local = moment.astimezone(zone) if moment and moment.tzinfo else None
        if local is not None and local.date() == day:
            fields: dict[str, object] = {
                "start": local,
                "end": local + DEFAULT_DURATION,
                "tz": zone.key,
            }
        else:
            fields = {"start": day, "end": day + timedelta(days=1)}
        out.append(
            _make(
                kind,  # type: ignore[arg-type]
                lodging.id,
                lodging.version,
                title=title,
                location=location,
                **fields,
            )
        )
    return out


def build_events(content: SyncContent) -> list[DesiredEvent]:
    """The desired events of one trip for one member, ordered by start, then rumbo_id."""
    start_date = content.start_date
    if start_date is None:
        return []
    loc = content.locale
    days = sorted(content.days, key=lambda d: (d.position, str(d.id)))
    date_of = {d.id: start_date + timedelta(days=i) for i, d in enumerate(days)}
    stops_by_day: dict[uuid.UUID, list[SyncStop]] = {}
    for s in sorted(content.stops, key=lambda s: (s.position, str(s.id))):
        stops_by_day.setdefault(s.day_id, []).append(s)

    zone_of: dict[uuid.UUID, ZoneInfo] = {}
    for d in days:
        zone_of[d.id] = _zone(d.first_stop_zone) or _UTC
    day_zones = {i: zone_of[d.id].key for i, d in enumerate(days) if zone_of[d.id] is not _UTC}

    events: list[DesiredEvent] = []
    for i, d in enumerate(days):
        day_date = date_of[d.id]
        title = (d.title or "").strip() or text(loc, "day_only", n=i + 1)
        events.append(
            _make(
                "day",
                d.id,
                d.version,
                title=title,
                start=day_date,
                end=day_date + timedelta(days=1),
            )
        )
        for s in stops_by_day.get(d.id, []):
            if (e := _stop_event(s, day_date, zone_of[d.id])) is not None:
                events.append(e)
    for lodging in sorted(content.lodgings, key=lambda x: str(x.id)):
        dates = [date_of[i] for i in lodging.day_ids if i in date_of]
        if not dates:
            continue
        first_day = next(d for d in days if date_of[d.id] == min(dates))
        events.extend(_lodging_events(lodging, min(dates), max(dates), zone_of[first_day.id], loc))
    for b in content.bookings:
        if (e := _booking_event(b, start_date, day_zones, loc)) is not None:
            events.append(e)

    def order(e: DesiredEvent) -> tuple[str, str]:
        start = e.event.start
        key = start.astimezone(_UTC).isoformat() if isinstance(start, datetime) else str(start)
        return (key if isinstance(start, datetime) else f"{start}T00:00:00", e.rumbo_id)

    return sorted(events, key=order)
