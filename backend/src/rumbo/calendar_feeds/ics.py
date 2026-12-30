"""RFC 5545 calendar of a trip for subscriptions. Pure: no database, no wall clock, so identical
data gives identical bytes. Mirrors the .ics download of the frontend (`export/ics.ts`) except
that it never carries confirmation codes. Booking times are local to their place's zone
(TZID plus one VTIMEZONE per used zone); a place without a zone gives UTC."""

import uuid
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

from rumbo.calendar_feeds.texts import booking_type_label, text
from rumbo.integrations.calendar.ical import date_value as _date_value
from rumbo.integrations.calendar.ical import dt_prop as _dt_prop
from rumbo.integrations.calendar.ical import escape_text, fold_line
from rumbo.integrations.calendar.ical import stamp as _stamp
from rumbo.integrations.calendar.ical import utc as _utc
from rumbo.integrations.calendar.ical import vtimezone as _vtimezone
from rumbo.integrations.calendar.ical import zone as _zone

PRODID = "-//Rumbo//Trip calendar//EN"
REFRESH = "PT1H"
_DEFAULT_DURATION = timedelta(hours=1)
_TRANSPORT_TYPES = frozenset({"flight", "train", "bus", "ferry"})


@dataclass(frozen=True)
class CalTrip:
    title: str
    start_date: date | None
    origin_name: str | None = None
    origin_updated_at: datetime | None = None


@dataclass(frozen=True)
class CalDay:
    id: uuid.UUID
    position: int
    title: str | None
    stay_place_name: str | None
    stop_names: list[str]
    updated_at: datetime


@dataclass(frozen=True)
class CalLodging:
    id: uuid.UUID
    place_name: str
    day_ids: list[uuid.UUID]
    updated_at: datetime
    place_address: str | None = None


@dataclass(frozen=True)
class CalBooking:
    id: uuid.UUID
    type: str
    provider: str | None
    starts_at: datetime
    ends_at: datetime | None
    location: str | None
    start_zone: str | None
    end_zone: str | None
    updated_at: datetime
    # Transport only: the flight/train/line/route number and the From/To place names.
    number: str | None = None
    from_name: str | None = None
    to_name: str | None = None


@dataclass(frozen=True)
class CalendarContent:
    trip: CalTrip
    locale: str = "en"
    days: list[CalDay] = field(default_factory=list)
    lodgings: list[CalLodging] = field(default_factory=list)
    bookings: list[CalBooking] = field(default_factory=list)


def transport_title(number: str | None, from_name: str, to_name: str) -> str:
    """Like the app's bookingTitle: 'IC 521 · Lisboa → Porto', else 'Lisboa → Porto'."""
    return f"{number + ' · ' if number else ''}{from_name} → {to_name}"


def _day_events(
    content: CalendarContent, start_date: date
) -> list[tuple[tuple[str, int, str], list[str]]]:
    loc = content.locale
    trip = content.trip
    ordered = sorted(content.days, key=lambda d: d.position)
    index = {d.id: i for i, d in enumerate(ordered)}
    events: list[tuple[tuple[str, int, str], list[str]]] = []
    origin = (trip.origin_name or "").strip()
    for i, day in enumerate(ordered):
        first_day = start_date + timedelta(days=i)
        title = (
            (day.title or "").strip()
            or day.stay_place_name
            or (day.stop_names[0] if day.stop_names else "")
        )
        summary = (
            text(loc, "day", n=i + 1, title=title) if title else text(loc, "day_only", n=i + 1)
        )
        stamp = day.updated_at
        parts = list(day.stop_names)
        if origin:
            if i == 0:
                parts.insert(0, text(loc, "start", place=origin))
            if i == len(ordered) - 1:
                parts.append(text(loc, "back", place=origin))
            if trip.origin_updated_at and (i == 0 or i == len(ordered) - 1):
                stamp = max(stamp, trip.origin_updated_at)
        lines = [
            "BEGIN:VEVENT",
            f"UID:{day.id}@rumbo",
            f"DTSTAMP:{_stamp(stamp)}",
            f"LAST-MODIFIED:{_stamp(stamp)}",
            f"DTSTART;VALUE=DATE:{_date_value(first_day)}",
            f"DTEND;VALUE=DATE:{_date_value(first_day + timedelta(days=1))}",
            f"SUMMARY:{escape_text(summary)}",
        ]
        if parts:
            lines.append(f"DESCRIPTION:{escape_text(chr(10).join(parts))}")
        lines.append("END:VEVENT")
        events.append(((_date_value(first_day), 0, str(day.id)), lines))

    for lodging in content.lodgings:
        idx = [index[d] for d in lodging.day_ids if d in index]
        if not idx:
            continue
        begin = start_date + timedelta(days=min(idx))
        stop = start_date + timedelta(days=max(idx) + 1)
        name = lodging.place_name.strip()
        summary = text(loc, "lodging", place=name or text(loc, "lodging_fallback"))
        lines = [
            "BEGIN:VEVENT",
            f"UID:{lodging.id}@rumbo",
            f"DTSTAMP:{_stamp(lodging.updated_at)}",
            f"LAST-MODIFIED:{_stamp(lodging.updated_at)}",
            f"DTSTART;VALUE=DATE:{_date_value(begin)}",
            f"DTEND;VALUE=DATE:{_date_value(stop)}",
            f"SUMMARY:{escape_text(summary)}",
        ]
        # LOCATION is the place's address when it has one (as the .ics download), else its name.
        where = (lodging.place_address or "").strip() or name
        if where:
            lines.append(f"LOCATION:{escape_text(where)}")
        lines.append("END:VEVENT")
        events.append(((_date_value(begin), 1, str(lodging.id)), lines))
    return events


def build_ics(content: CalendarContent) -> str:
    """The calendar as RFC 5545 text with CRLF line endings."""
    loc = content.locale
    trip = content.trip
    events: list[tuple[tuple[str, int, str], list[str]]] = []
    if trip.start_date:
        events.extend(_day_events(content, trip.start_date))

    years: dict[str, list[int]] = defaultdict(list)
    for b in content.bookings:
        start = _utc(b.starts_at)
        end = (
            _utc(b.ends_at) if b.ends_at and b.ends_at > b.starts_at else start + _DEFAULT_DURATION
        )
        start_zone = _zone(b.start_zone)
        end_zone = _zone(b.end_zone) or start_zone
        for zone, moment in ((start_zone, start), (end_zone, end)):
            if zone is not None:
                years[zone.key].extend([moment.year, moment.astimezone(zone).year])
        type_label = booking_type_label(loc, b.type)
        if b.type in _TRANSPORT_TYPES and b.from_name and b.to_name:
            summary = transport_title(b.number, b.from_name, b.to_name)
        elif b.provider:
            summary = text(loc, "booking", type=type_label, provider=b.provider)
        else:
            summary = type_label
        lines = [
            "BEGIN:VEVENT",
            f"UID:{b.id}@rumbo",
            f"DTSTAMP:{_stamp(b.updated_at)}",
            f"LAST-MODIFIED:{_stamp(b.updated_at)}",
            _dt_prop("DTSTART", start, start_zone),
            _dt_prop("DTEND", end, end_zone),
            f"SUMMARY:{escape_text(summary)}",
        ]
        if b.location:
            lines.append(f"LOCATION:{escape_text(b.location)}")
        lines.append("END:VEVENT")
        events.append(((start.strftime("%Y%m%dT%H%M%S"), 2, str(b.id)), lines))

    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        f"PRODID:{PRODID}",
        "CALSCALE:GREGORIAN",
        f"X-WR-CALNAME:{escape_text(text(loc, 'calendar_name', title=trip.title))}",
        f"REFRESH-INTERVAL;VALUE=DURATION:{REFRESH}",
        f"X-PUBLISHED-TTL:{REFRESH}",
    ]
    for key in sorted(years):
        zone = ZoneInfo(key)
        lines.extend(_vtimezone(zone, min(years[key]), max(years[key])))
    for _, event_lines in sorted(events, key=lambda e: e[0]):
        lines.extend(event_lines)
    lines.append("END:VCALENDAR")
    return "".join(fold_line(line) + "\r\n" for line in lines)
