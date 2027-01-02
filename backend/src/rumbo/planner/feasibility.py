"""Deterministic feasibility checks (docs/AI_FLOW.md section 2). Pure functions, no I/O, no LLM.

Each `check_*` takes plain dataclasses (built by `service.py` from the database) and returns
issues. Missing data never raises: no legs means no drive time, unknown opening hours means
"not closed", a trip without a start date skips date-based checks.

Opening hours are evaluated by `planner/opening_hours.py` (OSM `opening_hours` syntax). The data
is often old, so `closed`, `closes_during_visit` and `closed_all_day` are warnings worded as
possible and name OpenStreetMap. An
expression it cannot parse is treated as unknown and skipped.

Public holidays (PH): the library gets no country, so PH never matches by itself. On a day the
caller marks as a holiday (stored dates, see `service.holiday_flags`) each PH selector is rewritten
to that date's weekday ('PH off' on a Monday holiday becomes 'Mo off'), which keeps OSM's
later-rule-wins semantics. A PH selector with a day offset ('PH +1 day') is unknown (no warning).

Choices where the data model leaves room:
- A leg counts for the day of its destination stop (the drive to the next day's first stop is
  that morning's driving).
- `max_drive_minutes_per_day` defaults to 480 when the trip has none.
- `day_overfull` compares stop time plus drive time with the 08:00-22:00 window (840 min).
- With transport windows on a day (bookings/transport_windows.py), `day_overfull` subtracts the
  transport's busy minutes inside the 08:00-22:00 window, and `stop_outside_presence` warns about
  a stop planned before the day's inbound arrival or after its outbound departure (local times).
- `ev_range` flags every single drive leg longer than `ev_range_km`; a charging stop would have
  split it into shorter legs.
- `weather` flags a day whose forecast (passed in, never fetched here) reaches a threshold:
  heavy rain, likely rain with a real amount, strong gusts or heat. Missing values never flag.
- City trips (`travel_style == "city_trip"`) skip `drive_time_exceeded` and `ev_range` in
  `run_checks`.
- Transfers between stays on a city trip have no leg (see trips/legs.py), and only `drive` legs
  count as travel time, so they never count as walking time.
- `driving_after_dark` (soft warning, no setting) flags a `drive` leg with an end stop whose arrival
  is at least one minute after sunset at the end stop (sunset from planner/sun.py at the end
  stop's position, in its zone, on the arrival's local date). Arrival is the end stop's
  `planned_arrival` (local, on the end stop's day), else the from stop's `planned_departure`
  (local, on its day, in its zone) plus the leg's duration, converted to the end stop's zone;
  instants are compared, never clock strings. No warning without a trip start date, a known day,
  end stop coordinates and zone, or a known arrival; walking legs, the origin 'back' leg (no end
  stop) and city trips never warn. Polar day never warns, polar night warns for every timed drive.
- `closes_during_visit` (warning) flags a timed stop that is open on arrival but whose visit end
  (arrival plus `duration_minutes`, else `planned_departure`) is after the closing time of the open
  interval holding the arrival; no visit end, an always-open or past-midnight interval and a stop
  `closed` already flags give nothing. `closed_all_day` (warning) flags an untimed stop on a dated
  day whose `day_hours` is closed (PH through the same holidays mapping as `closed`). Unknown or
  unparseable hours never warn.
- `budget` sums stop price hints in the trip's budget currency (no FX yet) plus
  `extra_costs_minor` per day, fed by `service.planned_costs_by_day` (bookings and expenses).
"""

import uuid
from collections import defaultdict
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from typing import Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from rumbo.common.money import format_minor
from rumbo.integrations.weather import DailyForecast
from rumbo.planner.opening_hours import day_hours, is_open
from rumbo.planner.sun import sun_times
from rumbo.planner.transport import DayTransport

Severity = Literal["error", "warning"]
# Structured values behind an issue's English message, so a client can word it in its own language.
Params = dict[str, str | int | float | list[str] | list[dict[str, str]]]
Code = Literal[
    "drive_time_exceeded",
    "day_overfull",
    "closed",
    "closes_during_visit",
    "closed_all_day",
    "no_overnight",
    "stop_outside_presence",
    "ev_range",
    "unpaved_road",
    "ferry_on_leg",
    "budget",
    "unresolved_place",
    "weather",
    "driving_after_dark",
    "low_emission_zone",
]

DEFAULT_MAX_DRIVE_MINUTES = 480
DAY_START = time(8, 0)
DAY_END = time(22, 0)
# Weather thresholds (inclusive).
WEATHER_HEAVY_RAIN_MM = 20
WEATHER_RAIN_LIKELY_PERCENT = 80
WEATHER_RAIN_LIKELY_MM = 10
WEATHER_GUSTS_KMH = 75
WEATHER_HEAT_C = 38
DAY_WINDOW_MINUTES = (DAY_END.hour - DAY_START.hour) * 60


@dataclass(frozen=True)
class Issue:
    severity: Severity
    code: Code
    message: str
    day_id: uuid.UUID | None = None
    stop_id: uuid.UUID | None = None
    params: Params = field(default_factory=dict)


@dataclass(frozen=True)
class TripData:
    travel_style: str | None = None
    start_date: date | None = None
    vehicle_profile: str | None = None
    max_drive_minutes_per_day: int | None = None
    ev_range_km: int | None = None
    daily_budget_minor: int | None = None
    daily_budget_currency: str | None = None


@dataclass(frozen=True)
class DayData:
    id: uuid.UUID
    position: int
    overnight_stop_id: uuid.UUID | None = None
    has_lodging: bool = False  # days.lodging_id points at a live lodging
    # The night is spent in a flight/train/bus/ferry (see bookings/transport_windows.py); like a
    # lodging.
    has_overnight_transport: bool = False
    transport: tuple[DayTransport, ...] = ()  # this day's transport windows, local time


@dataclass(frozen=True)
class StopData:
    id: uuid.UUID
    day_id: uuid.UUID
    position: int
    kind: str = "other"
    name: str | None = None
    place_resolved: bool = True
    opening_hours: str | None = None
    planned_arrival: time | None = None
    planned_departure: time | None = None
    duration_minutes: int | None = None
    price_hint_minor: int | None = None
    price_hint_currency: str | None = None
    lon: float | None = None
    lat: float | None = None
    timezone: str | None = None  # IANA zone of the stop's place
    # The date a member confirmed the stop is open; the opening-hours checks skip that date.
    hours_confirmed_for: date | None = None


@dataclass(frozen=True)
class LegData:
    from_stop_id: uuid.UUID | None
    to_stop_id: uuid.UUID | None
    mode: str
    distance_m: int
    duration_s: int
    # Origin legs: 'start' (origin -> first stop, from_stop_id None) counts toward the first
    # stop's day, 'end' (last stop -> origin, to_stop_id None) toward the last stop's day.
    origin_end: str | None = None
    # Metres on unpaved roads and whether the leg takes a ferry; None = not known.
    unpaved_m: int | None = None
    has_ferry: bool | None = None
    # Stored low-emission zone snapshot: dicts with name/country_code (None = not known, [] = none).
    low_emission_zones: list[dict[str, str | None]] | None = None

    @property
    def stop_id(self) -> uuid.UUID | None:
        """The stop whose day the leg's time counts toward."""
        return self.to_stop_id if self.to_stop_id is not None else self.from_stop_id


def _label(stop: StopData) -> str:
    return stop.name or "A stop"


def _day_no(day: DayData) -> int:
    return day.position + 1


def _drive_minutes_by_day(
    stops: Sequence[StopData], legs: Sequence[LegData]
) -> dict[uuid.UUID, float]:
    day_of = {s.id: s.day_id for s in stops}
    totals: dict[uuid.UUID, float] = defaultdict(float)
    for leg in legs:
        if leg.mode == "drive" and leg.stop_id in day_of:
            totals[day_of[leg.stop_id]] += leg.duration_s / 60
    return totals


def _clock_minutes(t: time) -> int:
    return t.hour * 60 + t.minute


def _stop_minutes(stop: StopData) -> float:
    if stop.duration_minutes:
        return stop.duration_minutes
    # 0 or None: the planned span when both times are set, else 0 (never the per-kind default)
    if stop.planned_arrival and stop.planned_departure:
        a = stop.planned_arrival.hour * 60 + stop.planned_arrival.minute
        d = stop.planned_departure.hour * 60 + stop.planned_departure.minute
        return (d - a) % (24 * 60)  # a departure before the arrival ends the next day
    return 0


def check_drive_time(
    trip: TripData, days: Sequence[DayData], stops: Sequence[StopData], legs: Sequence[LegData]
) -> list[Issue]:
    limit = (
        trip.max_drive_minutes_per_day
        if trip.max_drive_minutes_per_day is not None
        else DEFAULT_MAX_DRIVE_MINUTES
    )
    totals = _drive_minutes_by_day(stops, legs)
    return [
        Issue(
            "warning",
            "drive_time_exceeded",
            f"Day {_day_no(day)} has {totals[day.id] / 60:.1f} h of driving "
            f"(limit {limit / 60:.1f} h).",
            day_id=day.id,
            params={
                "day": _day_no(day),
                "hours": round(totals[day.id] / 60, 1),
                "limit_hours": round(limit / 60, 1),
            },
        )
        for day in days
        if totals.get(day.id, 0) > limit
    ]


def _transport_minutes_in_window(day: DayData) -> int:
    """Union of the day's transport busy intervals, clipped to the DAY_START..DAY_END window."""
    lo = DAY_START.hour * 60 + DAY_START.minute
    hi = DAY_END.hour * 60 + DAY_END.minute
    clipped = sorted(
        (max(a, lo), min(b, hi))
        for w in day.transport
        for a, b in w.busy
        if min(b, hi) > max(a, lo)
    )
    total, end = 0, lo
    for a, b in clipped:
        a = max(a, end)
        if b > a:
            total += b - a
            end = b
    return total


def check_day_overfull(
    trip: TripData, days: Sequence[DayData], stops: Sequence[StopData], legs: Sequence[LegData]
) -> list[Issue]:
    drive = _drive_minutes_by_day(stops, legs)
    stop_minutes: dict[uuid.UUID, float] = defaultdict(float)
    for s in stops:
        stop_minutes[s.day_id] += _stop_minutes(s)
    issues = []
    for day in days:
        total = stop_minutes.get(day.id, 0) + drive.get(day.id, 0)
        away = _transport_minutes_in_window(day)
        if total <= DAY_WINDOW_MINUTES - away:
            continue
        params: Params = {
            "day": _day_no(day),
            "hours": round(total / 60, 1),
            "window_start": f"{DAY_START:%H:%M}",
            "window_end": f"{DAY_END:%H:%M}",
            "window_hours": DAY_WINDOW_MINUTES // 60,
        }
        if away:
            params["transport_hours"] = round(away / 60, 1)
            message = (
                f"Day {_day_no(day)} needs {total / 60:.1f} h but only "
                f"{(DAY_WINDOW_MINUTES - away) / 60:.1f} h of {DAY_START:%H:%M}-{DAY_END:%H:%M} "
                f"are left after {away / 60:.1f} h of transport."
            )
        else:
            message = (
                f"Day {_day_no(day)} needs {total / 60:.1f} h but "
                f"{DAY_START:%H:%M}-{DAY_END:%H:%M} has {DAY_WINDOW_MINUTES / 60:.0f} h."
            )
        issues.append(Issue("warning", "day_overfull", message, day_id=day.id, params=params))
    return issues


def check_stop_outside_presence(
    trip: TripData, days: Sequence[DayData], stops: Sequence[StopData]
) -> list[Issue]:
    """A stop planned before the inbound arrival or after the outbound departure of the same
    local date. Stop times are place-local (naive), transport times local to the day."""
    if trip.start_date is None:
        return []
    by_day: dict[uuid.UUID, list[StopData]] = defaultdict(list)
    for s in stops:
        by_day[s.day_id].append(s)
    issues = []
    for day in days:
        if not day.transport:
            continue
        date_ = trip.start_date + timedelta(days=day.position)
        for w in day.transport:
            for s in by_day.get(day.id, []):
                leaving = s.planned_departure or s.planned_arrival
                # a departure earlier than the arrival means the next day (+24 h)
                leaving_m = _clock_minutes(leaving) if leaving is not None else None
                if (
                    leaving_m is not None
                    and s.planned_arrival is not None
                    and s.planned_departure is not None
                    and s.planned_departure < s.planned_arrival
                ):
                    leaving_m += 24 * 60
                checks = []
                arrives = s.planned_arrival or s.planned_departure
                dep_t = w.departure.time().replace(second=0, microsecond=0)
                arr_t = w.arrival.time().replace(second=0, microsecond=0)
                if w.departure.date() == date_ == w.arrival.date():
                    # same-day transport: the stop must not overlap the trip itself
                    if arrives is not None and leaving_m is not None:
                        if arrives < arr_t and leaving_m > _clock_minutes(dep_t):
                            checks.append(("during", arrives, w.departure, "during"))
                else:
                    if w.arrival.date() == date_ and s.planned_arrival is not None:
                        if s.planned_arrival < arr_t:
                            checks.append(
                                ("arrival", s.planned_arrival, w.arrival, "before arrival")
                            )
                    if w.departure.date() == date_ and leaving is not None:
                        if leaving_m is not None and leaving_m > _clock_minutes(dep_t):
                            checks.append(("departure", leaving, w.departure, "after departure"))
                for boundary, at, moment, text in checks:
                    number = f" {w.number}" if w.number else ""
                    issues.append(
                        Issue(
                            "warning",
                            "stop_outside_presence",
                            f"{_label(s)} is planned at {at:%H:%M}, {text} of {w.kind}{number} "
                            f"at {moment:%H:%M}."
                            if boundary != "during"
                            else f"{_label(s)} is planned at {at:%H:%M}, while {w.kind}{number} "
                            f"runs ({moment:%H:%M}-{w.arrival:%H:%M}).",
                            day_id=day.id,
                            stop_id=s.id,
                            params={
                                "day": _day_no(day),
                                "name": s.name or "",
                                "time": f"{at:%H:%M}",
                                "kind": w.kind,
                                "number": w.number or "",
                                "boundary": boundary,
                                "transport_time": f"{moment:%H:%M}",
                            },
                        )
                    )
    return issues


def check_closed(
    trip: TripData,
    days: Sequence[DayData],
    stops: Sequence[StopData],
    holidays: Mapping[uuid.UUID, bool | str] | None = None,
) -> list[Issue]:
    """Arrival times are place-local (naive). `holidays` marks days (by id) that are public
    holidays in their country; PH rules only apply on those days, none without the mapping. A
    non-empty string value is the holiday's local name: the issue then names the holiday."""
    if trip.start_date is None:
        return []
    position = {d.id: d.position for d in days}
    issues = []
    for s in stops:
        if not s.opening_hours or s.planned_arrival is None or s.day_id not in position:
            continue
        when = datetime.combine(
            trip.start_date + timedelta(days=position[s.day_id]), s.planned_arrival
        )
        if s.hours_confirmed_for == when.date():
            continue
        holiday = (holidays or {}).get(s.day_id)
        if is_open(s.opening_hours, when, bool(holiday)) is False:
            name = holiday if isinstance(holiday, str) and holiday else None
            # The holiday variant only when the closure comes from a PH rule: _ph_to_weekday
            # rewrote the expression, so a plain weekly closure on a holiday keeps the old text.
            ph_rule = is_open(s.opening_hours, when, False) is not False
            params: Params = {
                "name": s.name or "",
                "date": f"{when:%Y-%m-%d}",
                "time": f"{when:%H:%M}",
            }
            if name is not None and ph_rule:
                params["holiday"] = name
                message = (
                    f"{_label(s)} may be closed on {when:%a %d %b} ({name}), "
                    "according to OpenStreetMap."
                )
            else:
                message = (
                    f"{_label(s)} may be closed on {when:%a %d %b} at {when:%H:%M}, "
                    "according to OpenStreetMap."
                )
            issues.append(
                Issue(
                    "warning",
                    "closed",
                    message,
                    day_id=s.day_id,
                    stop_id=s.id,
                    params=params,
                )
            )
    return issues


def _visit_end(s: StopData, arrival: datetime) -> datetime | None:
    """End of the visit: arrival + duration_minutes, else planned_departure.

    A duration of 0 or None uses planned_departure; without one the visit has no end. The end
    never moves past planned_departure.
    """
    planned = (
        datetime.combine(arrival.date(), s.planned_departure)
        if s.planned_departure is not None
        else None
    )
    if planned is not None and planned < arrival:
        planned += timedelta(days=1)  # a departure before the arrival ends the next day
    if planned is not None and planned <= arrival:
        planned = None
    if s.duration_minutes and s.duration_minutes > 0:
        end = arrival + timedelta(minutes=s.duration_minutes)
        return min(end, planned) if planned is not None else end
    return planned


def check_closes_during_visit(
    trip: TripData,
    days: Sequence[DayData],
    stops: Sequence[StopData],
    holidays: Mapping[uuid.UUID, bool | str] | None = None,
) -> list[Issue]:
    """A timed stop that is open on arrival but closes before the visit ends (place-local)."""
    if trip.start_date is None:
        return []
    position = {d.id: d.position for d in days}
    issues = []
    for s in stops:
        if not s.opening_hours or s.planned_arrival is None or s.day_id not in position:
            continue
        date_ = trip.start_date + timedelta(days=position[s.day_id])
        if s.hours_confirmed_for == date_:
            continue
        arrival = datetime.combine(date_, s.planned_arrival)
        end = _visit_end(s, arrival)
        holiday = bool((holidays or {}).get(s.day_id))
        if end is None or is_open(s.opening_hours, arrival, holiday) is not True:
            continue
        hours = day_hours(s.opening_hours, date_, holiday)
        if hours.kind != "open":
            continue
        arrived = f"{arrival:%H:%M}"
        closes = next((hi for lo, hi in hours.intervals if lo <= arrived < hi), None)
        # "24:00" means the date runs on into the next one: not a closing time
        if closes is None or closes == "24:00":
            continue
        if end.date() == date_ and f"{end:%H:%M}" <= closes:
            continue
        issues.append(
            Issue(
                "warning",
                "closes_during_visit",
                (
                    f"{_label(s)} may close at {closes}, before the visit ends on "
                    f"{arrival:%a %d %b}, according to OpenStreetMap."
                ),
                day_id=s.day_id,
                stop_id=s.id,
                params={
                    "day": position[s.day_id] + 1,
                    "name": s.name or "",
                    "time": arrived,
                    "closes": closes,
                },
            )
        )
    return issues


def check_closed_all_day(
    trip: TripData,
    days: Sequence[DayData],
    stops: Sequence[StopData],
    holidays: Mapping[uuid.UUID, bool | str] | None = None,
) -> list[Issue]:
    """An untimed stop on a day its opening hours are closed all day. A holiday name in
    `holidays` is added as `holiday` when a PH rule causes the closure."""
    if trip.start_date is None:
        return []
    position = {d.id: d.position for d in days}
    issues = []
    for s in stops:
        if not s.opening_hours or s.planned_arrival is not None or s.day_id not in position:
            continue
        date_ = trip.start_date + timedelta(days=position[s.day_id])
        if s.hours_confirmed_for == date_:
            continue
        holiday = (holidays or {}).get(s.day_id)
        if day_hours(s.opening_hours, date_, bool(holiday)).kind != "closed":
            continue
        params: Params = {
            "day": position[s.day_id] + 1,
            "name": s.name or "",
            "date": f"{date_:%Y-%m-%d}",
        }
        message = (
            f"{_label(s)} may be closed all day on {date_:%a %d %b}, according to OpenStreetMap."
        )
        name = holiday if isinstance(holiday, str) and holiday else None
        if name is not None and day_hours(s.opening_hours, date_, False).kind != "closed":
            params["holiday"] = name
            message = (
                f"{_label(s)} may be closed all day on {date_:%a %d %b} ({name}), "
                "according to OpenStreetMap."
            )
        issues.append(
            Issue(
                "warning",
                "closed_all_day",
                message,
                day_id=s.day_id,
                stop_id=s.id,
                params=params,
            )
        )
    return issues


def check_no_overnight(days: Sequence[DayData], stops: Sequence[StopData]) -> list[Issue]:
    if not days:
        return []
    last = max(d.position for d in days)
    sleeping = {s.day_id for s in stops if s.kind == "sleep"}
    return [
        Issue(
            "warning",
            "no_overnight",
            f"Day {_day_no(day)} has no place to sleep.",
            day_id=day.id,
            params={"day": _day_no(day)},
        )
        for day in days
        if day.position != last
        and day.overnight_stop_id is None
        and not day.has_lodging
        and not day.has_overnight_transport
        and day.id not in sleeping
    ]


def check_ev_range(
    trip: TripData, stops: Sequence[StopData], legs: Sequence[LegData]
) -> list[Issue]:
    if trip.vehicle_profile != "ev" or trip.ev_range_km is None:
        return []
    by_id = {s.id: s for s in stops}
    return [
        Issue(
            "error",
            "ev_range",
            f"Drive of {leg.distance_m / 1000:.0f} km exceeds the EV range of "
            f"{trip.ev_range_km} km; add a charging stop.",
            day_id=by_id[leg.stop_id].day_id,
            stop_id=leg.stop_id,
            params={"km": round(leg.distance_m / 1000), "range_km": trip.ev_range_km},
        )
        for leg in legs
        if leg.mode == "drive" and leg.stop_id in by_id and leg.distance_m / 1000 > trip.ev_range_km
    ]


UNPAVED_WARN_M = 1000  # strictly more than this warns


def check_leg_hazards(
    trip: TripData, days: Sequence[DayData], stops: Sequence[StopData], legs: Sequence[LegData]
) -> list[Issue]:
    """unpaved_road and ferry_on_leg for driving legs (origin legs included, walk legs never)."""
    by_id = {s.id: s for s in stops}
    day_no = {d.id: _day_no(d) for d in days}
    issues: list[Issue] = []
    for leg in legs:
        stop = by_id.get(leg.stop_id) if leg.stop_id else None
        if leg.mode != "drive" or stop is None or stop.day_id not in day_no:
            continue
        start = by_id.get(leg.from_stop_id) if leg.from_stop_id else None
        end = by_id.get(leg.to_stop_id) if leg.to_stop_id else None
        origin = {"from": _label(start) if start else "Start", "to": _label(end) if end else "Back"}
        # Params stay language-neutral: the origin side is empty and `origin_end` names it.
        # An unnamed stop is "…" plus a *_unnamed flag (the client words it); never English text.
        base: Params = {
            "day": day_no[stop.day_id],
            "from": (start.name or "…") if start else "",
            "to": (end.name or "…") if end else "",
        }
        if start and not start.name:
            base["from_unnamed"] = 1
        if end and not end.name:
            base["to_unnamed"] = 1
        if leg.origin_end:
            base["origin_end"] = leg.origin_end
        if leg.unpaved_m is not None and leg.unpaved_m > UNPAVED_WARN_M:
            km = round(leg.unpaved_m / 1000, 1)
            issues.append(
                Issue(
                    "warning",
                    "unpaved_road",
                    f"The drive from {origin['from']} to {origin['to']} has {km} km of "
                    "unpaved road; check your vehicle and rental terms.",
                    day_id=stop.day_id,
                    stop_id=stop.id,
                    params={**base, "km": km},
                )
            )
        if leg.has_ferry:
            issues.append(
                Issue(
                    "warning",
                    "ferry_on_leg",
                    f"The drive from {origin['from']} to {origin['to']} takes a ferry; "
                    "book the ferry.",
                    day_id=stop.day_id,
                    stop_id=stop.id,
                    params=base,
                )
            )
    return issues


def check_low_emission_zone(
    trip: TripData, days: Sequence[DayData], stops: Sequence[StopData], legs: Sequence[LegData]
) -> list[Issue]:
    """low_emission_zone: one warning per day whose driving legs cross a stored zone (origin legs
    count toward their stop's day like check_leg_hazards; walk legs and unknown snapshots never).
    Draft and reflow legs are in-memory and carry no snapshot, so they are not checked."""
    by_id = {s.id: s for s in stops}
    day_no = {d.id: _day_no(d) for d in days}
    per_day: dict[uuid.UUID, list[dict[str, str]]] = {}
    for leg in legs:
        stop = by_id.get(leg.stop_id) if leg.stop_id else None
        if leg.mode != "drive" or not leg.low_emission_zones or stop is None:
            continue
        if stop.day_id not in day_no:
            continue
        found = per_day.setdefault(stop.day_id, [])
        for z in leg.low_emission_zones:
            entry = {"name": z.get("name") or "", "country_code": z.get("country_code") or ""}
            if entry not in found:
                found.append(entry)
    issues: list[Issue] = []
    for day in days:
        zones = per_day.get(day.id)
        if not zones:
            continue
        names = ", ".join(z["name"] for z in zones if z["name"])
        countries = sorted({z["country_code"] for z in zones if z["country_code"]})
        issues.append(
            Issue(
                "warning",
                "low_emission_zone",
                "Your drive crosses a low-emission zone"
                + (f" ({names})" if names else "")
                + "; check the entry rules for your vehicle.",
                day_id=day.id,
                params={"day": day_no[day.id], "zones": zones, "countries": countries},
            )
        )
    return issues


def check_budget(
    trip: TripData,
    days: Sequence[DayData],
    stops: Sequence[StopData],
    extra_costs_minor: Mapping[uuid.UUID, int] | None = None,
) -> list[Issue]:
    """Stop price hints are per person, so they are compared with the per-person daily budget
    (`trips.daily_budget_minor`), not with budget x participants."""
    if trip.daily_budget_minor is None or trip.daily_budget_currency is None:
        return []  # no budget, or no currency to compare hints against
    extra = extra_costs_minor or {}
    totals: dict[uuid.UUID, int] = defaultdict(int)
    for s in stops:
        if s.price_hint_minor is not None and s.price_hint_currency == trip.daily_budget_currency:
            totals[s.day_id] += s.price_hint_minor
    currency = trip.daily_budget_currency
    return [
        Issue(
            "warning",
            "budget",
            f"Day {_day_no(day)} is planned at {format_minor(total, currency)} {currency}, "
            f"over the daily budget of "
            f"{format_minor(trip.daily_budget_minor, currency)} {currency}.",
            day_id=day.id,
            params={
                "day": _day_no(day),
                "total_minor": total,
                "limit_minor": trip.daily_budget_minor,
                "currency": currency,
            },
        )
        for day in days
        if (total := totals.get(day.id, 0) + extra.get(day.id, 0)) > trip.daily_budget_minor
    ]


def check_unresolved_place(stops: Sequence[StopData]) -> list[Issue]:
    return [
        Issue(
            "error",
            "unresolved_place",
            f"{_label(s)} could not be matched to a real place.",
            day_id=s.day_id,
            stop_id=s.id,
            params={"name": s.name or ""},
        )
        for s in stops
        if not s.place_resolved
    ]


def check_weather(
    days: Sequence[DayData], forecasts: Mapping[uuid.UUID, DailyForecast] | None
) -> list[Issue]:
    """`forecasts` maps day id to that day's forecast; days without one are skipped."""
    issues: list[Issue] = []
    for day in days:
        fc = (forecasts or {}).get(day.id)
        if fc is None:
            continue
        problems: list[tuple[str, str, Params]] = []
        rain = fc.precipitation_mm
        if rain is not None and rain >= WEATHER_HEAVY_RAIN_MM:
            problems.append((f"heavy rain ({rain:.0f} mm)", "heavy_rain", {"mm": round(rain)}))
        elif (
            rain is not None
            and rain >= WEATHER_RAIN_LIKELY_MM
            and fc.precipitation_probability is not None
            and fc.precipitation_probability >= WEATHER_RAIN_LIKELY_PERCENT
        ):
            problems.append(
                (
                    f"likely rain ({rain:.0f} mm, {fc.precipitation_probability}% chance)",
                    "likely_rain",
                    {"mm": round(rain), "chance": fc.precipitation_probability},
                )
            )
        if fc.wind_gusts_kmh is not None and fc.wind_gusts_kmh >= WEATHER_GUSTS_KMH:
            problems.append(
                (
                    f"strong gusts ({fc.wind_gusts_kmh:.0f} km/h)",
                    "strong_gusts",
                    {"kmh": round(fc.wind_gusts_kmh)},
                )
            )
        if fc.temp_max is not None and fc.temp_max >= WEATHER_HEAT_C:
            problems.append(
                (
                    f"very hot weather ({fc.temp_max:.0f} \u00b0C)",
                    "heat",
                    {"temp": round(fc.temp_max)},
                )
            )
        issues.extend(
            Issue(
                "warning",
                "weather",
                f"Day {_day_no(day)}: {text} forecast.",
                day_id=day.id,
                params={"day": _day_no(day), "problem": problem, **values},
            )
            for text, problem, values in problems
        )
    return issues


def _zone(name: str | None) -> ZoneInfo | None:
    if not name:
        return None
    try:
        return ZoneInfo(name)
    except ZoneInfoNotFoundError, ValueError, OSError:
        return None


def check_driving_after_dark(
    trip: TripData, days: Sequence[DayData], stops: Sequence[StopData], legs: Sequence[LegData]
) -> list[Issue]:
    """driving_after_dark: a drive that ends after sunset at the end stop (see module docstring)."""
    if trip.start_date is None:
        return []
    by_id = {s.id: s for s in stops}
    day_by_id = {d.id: d for d in days}
    issues: list[Issue] = []
    for leg in legs:
        if leg.mode != "drive" or leg.to_stop_id is None:
            continue
        end = by_id.get(leg.to_stop_id)
        end_day = day_by_id.get(end.day_id) if end else None
        end_tz = _zone(end.timezone) if end else None
        if end is None or end_day is None or end_tz is None or end.lat is None or end.lon is None:
            continue
        if end.planned_arrival is not None:
            end_date = trip.start_date + timedelta(days=end_day.position)
            arrival = datetime.combine(end_date, end.planned_arrival, tzinfo=end_tz)
        else:
            start = by_id.get(leg.from_stop_id) if leg.from_stop_id else None
            start_day = day_by_id.get(start.day_id) if start else None
            start_tz = _zone(start.timezone) if start else None
            if (
                start is None
                or start_day is None
                or start_tz is None
                or start.planned_departure is None
            ):
                continue
            dep_date = trip.start_date + timedelta(days=start_day.position)
            if (
                start.planned_arrival is not None
                and start.planned_departure < start.planned_arrival
            ):
                dep_date += timedelta(days=1)  # a departure before the arrival is the next day
            departure = datetime.combine(dep_date, start.planned_departure, tzinfo=start_tz)
            arrival = (departure + timedelta(seconds=leg.duration_s)).astimezone(end_tz)
        sun = sun_times(end.lat, end.lon, arrival.date(), str(end_tz))
        name = _label(end)
        clock = f"{arrival:%H:%M}"
        base: Params = {"day": _day_no(end_day), "name": end.name or "", "arrival": clock}
        if sun.polar == "night":
            issues.append(
                Issue(
                    "warning",
                    "driving_after_dark",
                    f"You arrive at {name} at {clock} during polar night.",
                    day_id=end.day_id,
                    stop_id=end.id,
                    params={**base, "polar_night": 1},
                )
            )
        elif sun.sunset is not None:
            late = (arrival - sun.sunset).total_seconds()
            if late >= 60:
                minutes = int(late // 60)
                issues.append(
                    Issue(
                        "warning",
                        "driving_after_dark",
                        f"You arrive at {name} at {clock}, {minutes} min after sunset.",
                        day_id=end.day_id,
                        stop_id=end.id,
                        params={**base, "minutes_after_sunset": minutes},
                    )
                )
    return issues


def run_checks(
    trip: TripData,
    days: Sequence[DayData],
    stops: Sequence[StopData],
    legs: Sequence[LegData],
    extra_costs_minor: Mapping[uuid.UUID, int] | None = None,
    forecasts: Mapping[uuid.UUID, DailyForecast] | None = None,
    holidays: Mapping[uuid.UUID, bool | str] | None = None,
) -> list[Issue]:
    """All checks, ordered by day position (trip-level issues last), then by check order."""
    city = trip.travel_style == "city_trip"  # no driving: skip drive time and EV range
    issues = [
        *([] if city else check_drive_time(trip, days, stops, legs)),
        *check_day_overfull(trip, days, stops, legs),
        *check_closed(trip, days, stops, holidays),
        *check_closes_during_visit(trip, days, stops, holidays),
        *check_closed_all_day(trip, days, stops, holidays),
        *check_no_overnight(days, stops),
        *check_stop_outside_presence(trip, days, stops),
        *([] if city else check_ev_range(trip, stops, legs)),
        *([] if city else check_leg_hazards(trip, days, stops, legs)),
        *([] if city else check_driving_after_dark(trip, days, stops, legs)),
        *([] if city else check_low_emission_zone(trip, days, stops, legs)),
        *check_budget(trip, days, stops, extra_costs_minor),
        *check_unresolved_place(stops),
        *check_weather(days, forecasts),
    ]
    rank = {d.id: d.position for d in days}
    return sorted(issues, key=lambda i: rank.get(i.day_id, len(rank)) if i.day_id else len(rank))
