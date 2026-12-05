"""Transport windows per trip day (pure, no I/O).

Turns live flight/train/bus/ferry bookings with `starts_at`/`ends_at` into `DayTransport`
windows keyed by day position (0-based, trip start date + position). Consumers: the
`no_overnight` check (a night spent in transit needs no bed), and later the stop-outside-presence
check, `day_overfull` and the AI prompts / chat assistant, which read the windows as they are.

Rules:
- Departure is shown in the start place's timezone, arrival in the end place's. A missing or
  unknown zone falls back to the zone of the first stop of the day (`day_zones`, found by the UTC
  date of the instant), then to UTC. (Bookings have no timezone column of their own yet.)
  The frontend twin (`frontend/src/features/bookings/transport.ts`) has no day stops at hand, so it
  falls back to the device zone instead of the first stop and UTC: for an invalid place zone the
  two sides can disagree on local time and day. Valid zones always agree.
- A booking spans every day from its local departure date to its local arrival date. Each day
  gets one window with `busy` intervals in minutes after local midnight: from departure to the end
  of the day, whole intermediate days, start of the arrival day to arrival.
- `covers_night` is true on a day when the traveller is still in transit at the end of it
  (departure date <= day < arrival date).
- No start date, or a booking without both times, yields no windows. Who travels is ignored: this
  is a group-level view.
"""

from collections import defaultdict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import UTC, date, datetime
from zoneinfo import ZoneInfo

TRANSPORT_TYPES = ("flight", "train", "bus", "ferry")
MINUTES_PER_DAY = 24 * 60
Interval = tuple[int, int]  # minutes after local midnight, start < end


@dataclass(frozen=True)
class TransportBooking:
    """One live transport booking as the service passes it in (names of its start/end places)."""

    id: str
    kind: str
    starts_at: datetime | None
    ends_at: datetime | None
    number: str | None = None
    from_name: str | None = None
    to_name: str | None = None
    from_zone: str | None = None
    to_zone: str | None = None


@dataclass(frozen=True)
class DayTransport:
    """One booking's part of one day. `departure`/`arrival` are the whole booking's local
    datetimes (aware, in `departure_zone`/`arrival_zone`); `busy` is this day's slice."""

    booking_id: str
    kind: str
    number: str | None
    from_name: str | None
    to_name: str | None
    departure: datetime
    arrival: datetime
    departure_zone: str
    arrival_zone: str
    busy: tuple[Interval, ...]
    covers_night: bool


def _zone(name: str | None) -> ZoneInfo | None:
    if not name:
        return None
    try:
        return ZoneInfo(name)
    except ValueError, KeyError, OSError:  # ZoneInfoNotFoundError is a KeyError
        return None


def _resolve(
    name: str | None, instant: datetime, start: date, day_zones: Mapping[int, str]
) -> tuple[str, ZoneInfo]:
    if (z := _zone(name)) is not None:
        return str(name), z
    position = (instant.astimezone(UTC).date() - start).days
    fallback = day_zones.get(position)
    if (z := _zone(fallback)) is not None:
        return str(fallback), z
    return "UTC", ZoneInfo("UTC")


def _minutes(moment: datetime) -> int:
    return moment.hour * 60 + moment.minute


def transport_windows(
    bookings: Iterable[TransportBooking],
    start_date: date | None,
    day_zones: Mapping[int, str] | None = None,
) -> dict[int, list[DayTransport]]:
    """Windows by day position. Days before the trip start are dropped; days after the last
    trip day are kept (the caller looks up the positions it has)."""
    if start_date is None:
        return {}
    zones = day_zones or {}
    out: dict[int, list[DayTransport]] = defaultdict(list)
    for b in bookings:
        if b.starts_at is None or b.ends_at is None or b.starts_at.tzinfo is None:
            continue
        if b.ends_at.tzinfo is None:
            continue
        dep_name, dep_tz = _resolve(b.from_zone, b.starts_at, start_date, zones)
        arr_name, arr_tz = _resolve(b.to_zone, b.ends_at, start_date, zones)
        dep = b.starts_at.astimezone(dep_tz)
        arr = b.ends_at.astimezone(arr_tz)
        first = (dep.date() - start_date).days
        last = max((arr.date() - start_date).days, first)
        for pos in range(max(first, 0), last + 1):
            begin = _minutes(dep) if pos == first else 0
            end = _minutes(arr) if pos == last else MINUTES_PER_DAY
            end = max(end, begin)
            out[pos].append(
                DayTransport(
                    booking_id=b.id,
                    kind=b.kind,
                    number=b.number,
                    from_name=b.from_name,
                    to_name=b.to_name,
                    departure=dep,
                    arrival=arr,
                    departure_zone=dep_name,
                    arrival_zone=arr_name,
                    busy=((begin, end),),
                    covers_night=pos < last,
                )
            )
    return dict(out)


def overnight_positions(windows: Mapping[int, list[DayTransport]]) -> set[int]:
    """Day positions whose night is spent in transit."""
    return {pos for pos, items in windows.items() if any(w.covers_night for w in items)}
