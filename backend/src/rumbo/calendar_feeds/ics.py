"""RFC 5545 calendar of a trip for subscriptions. Pure: no database, no wall clock, so identical
data gives identical bytes. Mirrors the .ics download of the frontend (`export/ics.ts`) except
that it never carries confirmation codes. Booking times are local to their place's zone
(TZID plus one VTIMEZONE per used zone); a place without a zone gives UTC."""

import uuid
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from rumbo.calendar_feeds.texts import booking_type_label, text

PRODID = "-//Rumbo//Trip calendar//EN"
REFRESH = "PT1H"
_FOLD_LIMIT = 75
_DEFAULT_DURATION = timedelta(hours=1)
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_CONTROL = {c: None for c in [*range(0, 9), 11, 12, *range(14, 32), 127]}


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


@dataclass(frozen=True)
class CalendarContent:
    trip: CalTrip
    locale: str = "en"
    days: list[CalDay] = field(default_factory=list)
    lodgings: list[CalLodging] = field(default_factory=list)
    bookings: list[CalBooking] = field(default_factory=list)


def escape_text(value: str) -> str:
    """RFC 5545 TEXT escaping; every line break (CR, LF, CRLF) becomes \\n, other control
    characters are dropped, so a value can never start a new property line."""
    value = value.translate(_CONTROL)
    value = value.replace("\\", "\\\\").replace(";", "\\;").replace(",", "\\,")
    return value.replace("\r\n", "\\n").replace("\r", "\\n").replace("\n", "\\n")


def fold_line(line: str) -> str:
    """Folds a content line at 75 octets (continuations start with a space), never inside a
    UTF-8 sequence."""
    out: list[str] = []
    current = ""
    size = 0
    for ch in line:
        n = len(ch.encode("utf-8"))
        if size + n > _FOLD_LIMIT:
            out.append(current)
            current = " "
            size = 1
        current += ch
        size += n
    out.append(current)
    return "\r\n".join(out)


def _utc(dt: datetime) -> datetime:
    return dt.astimezone(UTC)


def _stamp(dt: datetime) -> str:
    return _utc(dt).strftime("%Y%m%dT%H%M%SZ")


def _date_value(d: date) -> str:
    return d.strftime("%Y%m%d")


def _zone(name: str | None) -> ZoneInfo | None:
    if not name:
        return None
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError, ValueError, OSError:
        return None


def _offset(seconds: timedelta) -> str:
    total = int(seconds.total_seconds())
    sign = "+" if total >= 0 else "-"
    total = abs(total)
    return f"{sign}{total // 3600:02d}{total % 3600 // 60:02d}"


def _local(dt: datetime, zone: ZoneInfo | None) -> str:
    if zone is None:
        return f"{_stamp(dt)}"
    return dt.astimezone(zone).strftime("%Y%m%dT%H%M%S")


def _dt_prop(name: str, dt: datetime, zone: ZoneInfo | None) -> str:
    if zone is None:
        return f"{name}:{_stamp(dt)}"
    return f"{name};TZID={zone.key}:{_local(dt, zone)}"


def _vtimezone(zone: ZoneInfo, first_year: int, last_year: int) -> list[str]:
    """A VTIMEZONE with the zone's offset changes from Jan 1 of `first_year` to the end of
    `last_year` (a baseline component, then one per transition); one STANDARD when it has none."""
    start = datetime(first_year, 1, 1, tzinfo=UTC)
    end = datetime(last_year + 1, 1, 1, tzinfo=UTC)

    def at(ts: int) -> datetime:
        return (_EPOCH + timedelta(seconds=ts)).astimezone(zone)

    def components(
        kind: str, onset: datetime, before: timedelta, after: timedelta, name: str
    ) -> list[str]:
        return [
            f"BEGIN:{kind}",
            f"DTSTART:{onset.strftime('%Y%m%dT%H%M%S')}",
            f"TZOFFSETFROM:{_offset(before)}",
            f"TZOFFSETTO:{_offset(after)}",
            f"TZNAME:{escape_text(name)}",
            f"END:{kind}",
        ]

    first = start.astimezone(zone)
    first_offset = first.utcoffset() or timedelta(0)
    transitions: list[list[str]] = []
    lo = int((start - _EPOCH).total_seconds())
    stop = int((end - _EPOCH).total_seconds())
    day = 86400
    while lo < stop:
        hi = min(lo + day, stop)
        if at(lo).utcoffset() != at(hi).utcoffset():
            a, b = lo, hi  # offset(a) is the old one, offset(b) the new one
            while b - a > 1:
                mid = (a + b) // 2
                if at(mid).utcoffset() == at(a).utcoffset():
                    a = mid
                else:
                    b = mid
            before = at(a).utcoffset() or timedelta(0)
            after_dt = at(b)
            after = after_dt.utcoffset() or timedelta(0)
            onset = (_EPOCH + timedelta(seconds=b) + before).replace(tzinfo=None)
            kind = "DAYLIGHT" if after_dt.dst() else "STANDARD"
            transitions.append(components(kind, onset, before, after, after_dt.tzname() or ""))
        lo = hi
    base_kind = "DAYLIGHT" if first.dst() else "STANDARD"
    base = components(
        base_kind,
        first.replace(tzinfo=None),
        first_offset,
        first_offset,
        first.tzname() or "",
    )
    lines = ["BEGIN:VTIMEZONE", f"TZID:{zone.key}", *base]
    for t in transitions:
        lines.extend(t)
    lines.append("END:VTIMEZONE")
    return lines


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
        lines = [
            "BEGIN:VEVENT",
            f"UID:{lodging.id}@rumbo",
            f"DTSTAMP:{_stamp(lodging.updated_at)}",
            f"LAST-MODIFIED:{_stamp(lodging.updated_at)}",
            f"DTSTART;VALUE=DATE:{_date_value(begin)}",
            f"DTEND;VALUE=DATE:{_date_value(stop)}",
            f"SUMMARY:{escape_text(text(loc, 'lodging', place=lodging.place_name))}",
        ]
        if lodging.place_name.strip():
            lines.append(f"LOCATION:{escape_text(lodging.place_name)}")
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
        summary = (
            text(loc, "booking", type=type_label, provider=b.provider) if b.provider else type_label
        )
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
