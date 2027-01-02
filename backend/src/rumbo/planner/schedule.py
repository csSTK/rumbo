"""Per-day schedule (ETAs). Pure: no I/O, no LLM.

Walks a day's stops in order: the first stop starts at `planned_arrival` or the day start; each
later stop arrives after the previous departure plus the live leg between them, unless it has a
fixed `planned_arrival`. Departure is the fixed `planned_departure`, else arrival plus the
stop's duration (explicit `duration_minutes`, else the planned arrival/departure span, else the
per-kind default). An explicit duration of 0 uses the planned arrival/departure span when both
times are set, otherwise it is a real zero-minute visit, never the per-kind default.
A stop whose arrival cannot be derived (no live leg from the previous stop,
or the previous stop is itself unknown) is `unknown`, with no times, until a fixed arrival
makes the chain known again. Times wrap at midnight and are flagged with `next_day`.
"""

import uuid
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import time

DEFAULT_DURATION_MINUTES: dict[str, int] = {
    "sight": 90,
    "food": 60,
    "sleep": 0,
    "fuel": 15,
    "charging": 30,
    "transport": 0,
    "other": 30,
}
_DAY = 24 * 60


@dataclass(frozen=True)
class ScheduleStop:
    id: uuid.UUID
    kind: str = "other"
    planned_arrival: time | None = None
    planned_departure: time | None = None
    duration_minutes: int | None = None


@dataclass(frozen=True)
class ScheduleLeg:
    from_stop_id: uuid.UUID
    to_stop_id: uuid.UUID
    mode: str
    duration_s: int


@dataclass(frozen=True)
class StopEta:
    stop_id: uuid.UUID
    arrival: time | None
    departure: time | None
    arrival_fixed: bool
    departure_fixed: bool
    duration_minutes: int
    duration_is_default: bool
    unknown: bool
    next_day: bool  # departure (or arrival when departure is unknown) is past midnight


def _minutes(t: time) -> int:
    return t.hour * 60 + t.minute


def _time(minutes: int) -> time:
    m = minutes % _DAY
    return time(m // 60, m % 60)


def _duration(stop: ScheduleStop) -> tuple[int, bool]:
    if stop.duration_minutes:
        return stop.duration_minutes, False
    span = None
    if stop.planned_arrival and stop.planned_departure:
        # a departure before the arrival ends the next day
        span = (_minutes(stop.planned_departure) - _minutes(stop.planned_arrival)) % _DAY
    if stop.duration_minutes == 0:
        return span or 0, False
    if span is not None:
        return span, False
    return DEFAULT_DURATION_MINUTES.get(stop.kind, DEFAULT_DURATION_MINUTES["other"]), True


def compute_schedule(
    day_start: time, stops: Sequence[ScheduleStop], legs: Sequence[ScheduleLeg]
) -> list[StopEta]:
    """ETAs for one day's stops (already ordered by position)."""
    leg_s = {(lg.from_stop_id, lg.to_stop_id): lg.duration_s for lg in legs}
    out: list[StopEta] = []
    prev: StopEta | None = None
    prev_departure_min: int | None = None  # absolute minutes, may exceed 24 h
    for i, stop in enumerate(stops):
        duration, is_default = _duration(stop)
        arrival_min: int | None
        if stop.planned_arrival is not None:
            arrival_min = _minutes(stop.planned_arrival)
        elif i == 0:
            arrival_min = _minutes(day_start)
        elif (
            prev is not None and prev_departure_min is not None and (prev.stop_id, stop.id) in leg_s
        ):
            arrival_min = prev_departure_min + round(leg_s[(prev.stop_id, stop.id)] / 60)
        else:
            arrival_min = None
        departure_min: int | None
        if stop.planned_departure is not None:
            departure_min = _minutes(stop.planned_departure)
            if arrival_min is not None and departure_min < arrival_min:
                departure_min += _DAY
        elif arrival_min is not None:
            departure_min = arrival_min + duration
        else:
            departure_min = None
        last = departure_min if departure_min is not None else arrival_min
        eta = StopEta(
            stop_id=stop.id,
            arrival=_time(arrival_min) if arrival_min is not None else None,
            departure=_time(departure_min) if departure_min is not None else None,
            arrival_fixed=stop.planned_arrival is not None,
            departure_fixed=stop.planned_departure is not None,
            duration_minutes=duration,
            duration_is_default=is_default,
            unknown=arrival_min is None,
            next_day=last is not None and last >= _DAY,
        )
        out.append(eta)
        prev, prev_departure_min = eta, departure_min
    return out
