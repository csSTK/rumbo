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


def _rewritten(rule: str, weekday: int, holiday: bool) -> str | None:
    return _ph_to_weekday(rule, _WEEKDAYS[weekday]) if holiday else rule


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
    if state == State.UNKNOWN:
        return None
    if state == State.OPEN:
        return True
    # closed by the library: a spill-over from a previous night may still apply (see _folded_spans)
    rewritten = _rewritten(rule, moment.weekday(), holiday)
    folded = None if rewritten is None else _folded_spans(rewritten, moment.date())
    return folded is not None and any(lo <= moment < hi for lo, hi in folded)


def _hhmm(moment: datetime, day: date) -> str:
    return "24:00" if moment.date() > day else f"{moment:%H:%M}"


def _open_spans(parsed: OpeningHours, day: date) -> list[tuple[datetime, datetime]] | None:
    """Open spans of `day` (clipped to it); None when any interval of the day is unknown."""
    start = datetime.combine(day, time.min)
    end = start + timedelta(days=1)
    spans: list[tuple[datetime, datetime]] = []
    try:
        for lo, hi, state, _comment in parsed.intervals(start, end):
            if state == State.UNKNOWN:
                return None
            if state == State.OPEN:
                spans.append(
                    (max(lo.replace(tzinfo=None), start), min(hi.replace(tzinfo=None), end))
                )
    except ParserError, ValueError, OverflowError:
        return None
    return [(lo, hi) for lo, hi in spans if hi > lo]


def _split_groups(rule: str) -> list[str] | None:
    """The ';' groups of a rule (outside quoted comments); None for a rule with a '||' fallback."""
    parts = rule.split('"')
    if any("||" in parts[i] for i in range(0, len(parts), 2)):
        return None
    groups: list[str] = []
    current = ""
    for i, part in enumerate(parts):
        if i % 2 == 1:
            current += f'"{part}"'
            continue
        pieces = part.split(";")
        current += pieces[0]
        for piece in pieces[1:]:
            groups.append(current)
            current = piece
    groups.append(current)
    return groups


def _merge(spans: list[tuple[datetime, datetime]]) -> list[tuple[datetime, datetime]]:
    merged: list[tuple[datetime, datetime]] = []
    for lo, hi in sorted(spans):
        if merged and lo <= merged[-1][1]:
            merged[-1] = (merged[-1][0], max(merged[-1][1], hi))
        else:
            merged.append((lo, hi))
    return merged


def _folded_spans(rule: str, day: date) -> list[tuple[datetime, datetime]] | None:
    """Open spans of `day` where a later ';' group replaces the whole date only when it names it.

    The library drops the part of a previous night that spills past midnight into `day` as soon as
    any rule names `day`, even an earlier one ('Su-Th 17:00-24:00; Fr,Sa 17:00-02:00' is closed on
    Sunday 00:30). OSM semantics: only a later rule naming the date replaces it, so the spill of
    'Fr,Sa' into Sunday stays. Each group is evaluated alone; a group that names the date replaces
    what the earlier ones gave, one that does not adds its spill-over."""
    groups = _split_groups(rule)
    if groups is None or len(groups) < 2:
        return None
    probe = ["Mo-Su 00:00-24:00", "off"]
    state: list[tuple[datetime, datetime]] = []
    for index, group in enumerate(groups):
        try:
            own = _open_spans(OpeningHours(group), day)
            if own is None:
                return None
            if index == 0:
                state = own
                continue
            full = _open_spans(OpeningHours(f"{probe[0]}; {group}"), day)
            empty = _open_spans(OpeningHours(f"{probe[1]}; {group}"), day)
        except ParserError, ValueError, OverflowError:
            return None
        if full is None or empty is None:
            return None
        names_day = full == empty
        state = own if names_day else _merge([*state, *own])
    return state


def _hours_from(spans: list[tuple[datetime, datetime]], day: date) -> DayHours:
    if not spans:
        return DayHours("closed")
    intervals = tuple((f"{lo:%H:%M}", _hhmm(hi, day)) for lo, hi in spans)
    if intervals == (("00:00", "24:00"),):
        return DayHours("always", intervals)
    return DayHours("open", intervals)


def day_hours(rule: str, day: date, holiday: bool = False) -> DayHours:
    effective = _rewritten(rule, day.weekday(), holiday)
    parsed = None if effective is None else _parse(effective, day.weekday(), False)
    if effective is None or parsed is None:
        return _UNKNOWN_DAY
    spans = _open_spans(parsed, day)
    if spans is None:
        return _UNKNOWN_DAY
    folded = _folded_spans(effective, day)
    return _hours_from(_merge(folded) if folded is not None else spans, day)


def week_hours(rule: str, monday: date, holidays: Collection[date] = ()) -> list[DayHours]:
    """The seven dates from `monday` on; dates in `holidays` use their PH rules."""
    return [
        day_hours(rule, d, d in holidays) for d in (monday + timedelta(days=i) for i in range(7))
    ]


_NO_FOLD = datetime.min  # sentinel: no folded answer
_SCAN_DAYS = 8


def _day_spans(rule: str, day: date, holiday: bool) -> list[tuple[datetime, datetime]] | None:
    """Open spans of `day` as `day_hours` sees them (spill rule included); None when unknown."""
    hours = day_hours(rule, day, holiday)
    if hours.kind == "unknown":
        return None
    spans = []
    for lo, hi in hours.intervals:
        end = datetime.combine(day, time.min) + timedelta(days=1) if hi == "24:00" else None
        spans.append(
            (
                datetime.combine(day, time.fromisoformat(lo)),
                end or datetime.combine(day, time.fromisoformat(hi)),
            )
        )
    return spans


def _next_change_folded(rule: str, moment: datetime, holiday: bool) -> datetime | None:
    """next_change on the same spill rule as `day_hours`, for rules with several ';' groups.

    Returns `_NO_FOLD` when the rule needs no folding or a scanned day is unknown (the library's
    answer is used then), else the next instant the open/closed state changes (None: never within
    the scanned days)."""
    effective = _rewritten(rule, moment.weekday(), holiday)
    if effective is None or _folded_spans(effective, moment.date()) is None:
        return _NO_FOLD
    spans: list[tuple[datetime, datetime]] = []
    for offset in range(_SCAN_DAYS):
        day = moment.date() + timedelta(days=offset)
        day_spans = _day_spans(rule, day, holiday and offset == 0)
        if day_spans is None:
            return _NO_FOLD
        spans.extend(day_spans)
    scan_end = datetime.combine(moment.date() + timedelta(days=_SCAN_DAYS), time.min)
    merged = _merge(spans)
    for lo, hi in merged:
        if lo <= moment < hi:
            return hi if hi < scan_end else _NO_FOLD
        if lo > moment:
            return lo
    return _NO_FOLD


def next_change(rule: str, moment: datetime, holiday: bool = False) -> datetime | None:
    """The next place-local naive instant the open/closed state changes; None when it never does
    or the rule is unsupported."""
    parsed = _parse(rule, moment.weekday(), holiday)
    if parsed is None:
        return None
    folded = _next_change_folded(rule, moment, holiday)
    if folded is not _NO_FOLD:
        return folded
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
    hours = day_hours(rule, day, holiday)
    if hours.kind in ("open", "always"):
        return "open"
    if hours.kind == "closed":
        return "closed"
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
