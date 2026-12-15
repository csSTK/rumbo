"""Opening-hours evaluation over OSM `opening_hours` rules. Pure functions, no I/O.

Wraps the `opening-hours-py` library (Rust parser). A rule it cannot parse (or that needs data the
library lacks) is unknown: `None` / kind `unknown`, never an exception.

Public holidays (PH): the library gets no country, so PH never matches by itself. On a day the
caller marks as a holiday each PH selector is rewritten to that date's weekday ('PH off' on a Monday
holiday becomes 'Mo off'), which keeps OSM's later-rule-wins order. A PH rule with a day offset
('PH +1 day') cannot be rewritten and is unknown on a holiday.

The frontend evaluator (`rumbo-ksh.2`) supports a subset and is checked against the same cases in
`backend/tests/planner/opening_hours_reference.json`.
"""

import re
from collections.abc import Collection
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from typing import Literal

from opening_hours import OpeningHours, ParserError, State

DayKind = Literal["open", "closed", "always", "unknown"]

_PH = re.compile(r"(?<![A-Za-z])PH(?![A-Za-z])")
_PH_OFFSET = re.compile(r"(?<![A-Za-z])PH\s*[+-]\s*\d")
_WEEKDAYS = ("Mo", "Tu", "We", "Th", "Fr", "Sa", "Su")


@dataclass(frozen=True)
class DayHours:
    """Opening hours of one local date. `intervals` are (HH:MM, HH:MM) pairs inside that date
    (an interval running past midnight is clipped; the end of the date is "24:00"). `always`
    means open the whole date (intervals is [("00:00", "24:00")]); `closed` and `unknown` have
    no intervals."""

    kind: DayKind
    intervals: tuple[tuple[str, str], ...] = ()


_UNKNOWN_DAY = DayHours("unknown")


def _ph_to_weekday(expression: str, weekday: str) -> str | None:
    """Replace PH selectors outside quoted comments by `weekday`; None when one has an offset."""
    parts = expression.split('"')  # odd parts are inside quotes
    for i in range(0, len(parts), 2):
        if _PH_OFFSET.search(parts[i]):
            return None
        parts[i] = _PH.sub(weekday, parts[i])
    return '"'.join(parts)


def _parse(rule: str, weekday: int, holiday: bool) -> OpeningHours | None:
    if holiday:
        rewritten = _ph_to_weekday(rule, _WEEKDAYS[weekday])
        if rewritten is None:
            return None
        rule = rewritten
    try:
        return OpeningHours(rule)
    except ParserError, ValueError, OverflowError:
        return None


def is_open(rule: str, moment: datetime, holiday: bool = False) -> bool | None:
    """True/False at the place-local naive `moment`; None when the rule is unsupported or its state
    is 'unknown'."""
    parsed = _parse(rule, moment.weekday(), holiday)
    if parsed is None:
        return None
    try:
        state, _comment = parsed.state(moment)
    except ParserError, ValueError, OverflowError:
        return None
    return None if state == State.UNKNOWN else state == State.OPEN


def _hhmm(moment: datetime, day: date) -> str:
    return "24:00" if moment.date() > day else f"{moment:%H:%M}"


def day_hours(rule: str, day: date, holiday: bool = False) -> DayHours:
    parsed = _parse(rule, day.weekday(), holiday)
    if parsed is None:
        return _UNKNOWN_DAY
    start = datetime.combine(day, time.min)
    end = start + timedelta(days=1)
    open_spans: list[tuple[datetime, datetime]] = []
    try:
        for lo, hi, state, _comment in parsed.intervals(start, end):
            if state == State.UNKNOWN:
                return _UNKNOWN_DAY
            if state == State.OPEN:
                open_spans.append(
                    (max(lo.replace(tzinfo=None), start), min(hi.replace(tzinfo=None), end))
                )
    except ParserError, ValueError, OverflowError:
        return _UNKNOWN_DAY
    spans = [(lo, hi) for lo, hi in open_spans if hi > lo]
    if not spans:
        return DayHours("closed")
    intervals = tuple((f"{lo:%H:%M}", _hhmm(hi, day)) for lo, hi in spans)
    if intervals == (("00:00", "24:00"),):
        return DayHours("always", intervals)
    return DayHours("open", intervals)


def week_hours(rule: str, monday: date, holidays: Collection[date] = ()) -> list[DayHours]:
    """The seven dates from `monday` on; dates in `holidays` use their PH rules."""
    return [
        day_hours(rule, d, d in holidays) for d in (monday + timedelta(days=i) for i in range(7))
    ]


def next_change(rule: str, moment: datetime, holiday: bool = False) -> datetime | None:
    """The next place-local naive instant the open/closed state changes; None when it never does
    or the rule is unsupported."""
    parsed = _parse(rule, moment.weekday(), holiday)
    if parsed is None:
        return None
    try:
        changed = parsed.next_change(moment)
    except ParserError, ValueError, OverflowError:
        return None
    return None if changed is None else changed.replace(tzinfo=None)


def opening_state(
    rule: str, day: date, holiday: bool = False
) -> Literal["open", "unknown", "closed"]:
    """Whether a place is open at any moment of `day`: 'open', 'closed' or 'unknown' (an
    unreadable rule, a PH offset on a holiday, or only unclear intervals)."""
    parsed = _parse(rule, day.weekday(), holiday)
    if parsed is None:
        return "unknown"
    start = datetime.combine(day, time.min)
    try:
        states = {state for _, _, state, _ in parsed.intervals(start, start + timedelta(days=1))}
    except ParserError, ValueError, OverflowError:
        return "unknown"
    if State.OPEN in states:
        return "open"
    if State.UNKNOWN in states:
        return "unknown"
    return "closed"
