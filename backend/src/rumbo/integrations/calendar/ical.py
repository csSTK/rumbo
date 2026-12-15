"""Pure RFC 5545 helpers shared by the trip calendar feed (`calendar_feeds/ics.py`) and the
CalDAV adapter: text escaping, line folding, TZID properties and VTIMEZONE components."""

from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

_FOLD_LIMIT = 75
_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_CONTROL = {c: None for c in [*range(0, 9), 11, 12, *range(14, 32), 127]}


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


def utc(dt: datetime) -> datetime:
    return dt.astimezone(UTC)


def stamp(dt: datetime) -> str:
    return utc(dt).strftime("%Y%m%dT%H%M%SZ")


def date_value(d: date) -> str:
    return d.strftime("%Y%m%d")


def zone(name: str | None) -> ZoneInfo | None:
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
        return f"{stamp(dt)}"
    return dt.astimezone(zone).strftime("%Y%m%dT%H%M%S")


def dt_prop(name: str, dt: datetime, zone: ZoneInfo | None) -> str:
    if zone is None:
        return f"{name}:{stamp(dt)}"
    return f"{name};TZID={zone.key}:{_local(dt, zone)}"


def vtimezone(zone: ZoneInfo, first_year: int, last_year: int) -> list[str]:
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


def unfold(text: str) -> list[str]:
    """Content lines of an iCalendar text with folded continuation lines joined."""
    joined = text.replace("\r\n", "\n").replace("\r", "\n")
    out: list[str] = []
    for line in joined.split("\n"):
        if line[:1] in (" ", "\t") and out:
            out[-1] += line[1:]
        elif line:
            out.append(line)
    return out


def unescape_text(value: str) -> str:
    """Reverses `escape_text` (also accepts \\N)."""
    out: list[str] = []
    i = 0
    while i < len(value):
        ch = value[i]
        if ch == "\\" and i + 1 < len(value):
            nxt = value[i + 1]
            out.append("\n" if nxt in "nN" else nxt)
            i += 2
        else:
            out.append(ch)
            i += 1
    return "".join(out)
