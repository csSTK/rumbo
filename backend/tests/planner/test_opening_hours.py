import json
from datetime import date, datetime
from pathlib import Path

import pytest

from rumbo.planner.opening_hours import (
    DayHours,
    _folded_spans,
    day_hours,
    is_open,
    next_change,
    opening_state,
    week_hours,
)

_FIXTURE = json.loads((Path(__file__).parent / "opening_hours_reference.json").read_text())
CASES = _FIXTURE["cases"]


@pytest.mark.parametrize("case", CASES, ids=[f"{c['type']}: {c['name']}" for c in CASES])
def test_matches_reference(case: dict) -> None:  # type: ignore[type-arg]
    if case["type"] == "is_open":
        moment = datetime.fromisoformat(case["moment"])
        assert is_open(case["rule"], moment, case["holiday"]) is case["backend"]
    else:
        result = day_hours(case["rule"], date.fromisoformat(case["date"]), case["holiday"])
        assert result.kind == case["backend"]["kind"]
        assert [list(i) for i in result.intervals] == case["backend"]["intervals"]


def test_fixture_covers_enough_cases() -> None:
    assert len(CASES) >= 25
    unsupported = [c for c in CASES if c["name"].startswith("unsupported")]
    assert len(unsupported) >= 5
    for case in unsupported:
        assert case["frontend"] in (None, {"kind": "unknown", "intervals": []})


@pytest.mark.parametrize("rule", ["", "xyz", "Mo-Fr 25:99", "\x00", "Mo " * 500])
def test_garbage_rule_is_unknown_and_never_raises(rule: str) -> None:
    assert is_open(rule, datetime(2026, 12, 14, 10, 0)) is None
    assert day_hours(rule, date(2026, 12, 14)) == DayHours("unknown")
    assert next_change(rule, datetime(2026, 12, 14, 10, 0)) is None


def test_week_hours_applies_holiday_only_to_listed_dates() -> None:
    rule = "Mo-Su 10:00-18:00; PH off"
    week = week_hours(rule, date(2026, 12, 14), {date(2026, 12, 16)})
    assert [d.kind for d in week] == ["open", "open", "closed", "open", "open", "open", "open"]


def test_next_change_gives_the_closing_time() -> None:
    assert next_change("Mo-Fr 09:00-17:00", datetime(2026, 12, 14, 10, 0)) == datetime(
        2026, 12, 14, 17, 0
    )
    assert next_change("24/7", datetime(2026, 12, 14, 10, 0)) is None


_SPILL_RULES = ["Su off; Fr,Sa 17:00-02:00", "Su-Th 17:00-24:00; Fr,Sa 17:00-02:00"]


@pytest.mark.parametrize("rule", _SPILL_RULES)
def test_opening_state_keeps_the_spill_of_a_later_rule(rule: str) -> None:
    sunday = date(2026, 12, 13)
    assert day_hours(rule, sunday).kind == "open"
    assert opening_state(rule, sunday) == "open"


@pytest.mark.parametrize("rule", _SPILL_RULES)
def test_next_change_follows_the_spill_of_a_later_rule(rule: str) -> None:
    assert is_open(rule, datetime(2026, 12, 13, 0, 30)) is True
    assert next_change(rule, datetime(2026, 12, 13, 0, 30)) == datetime(2026, 12, 13, 2, 0)
    # Saturday evening: still open past midnight, closes at 02:00 on Sunday
    assert next_change(rule, datetime(2026, 12, 12, 20, 0)) == datetime(2026, 12, 13, 2, 0)


_SUNDAY = date(2026, 12, 13)
_SATURDAY = date(2026, 12, 12)


def _span(day: date, lo: tuple[int, int], hi: tuple[int, int]) -> tuple[datetime, datetime]:
    return (
        datetime(day.year, day.month, day.day, *lo),
        datetime(day.year, day.month, day.day, *hi),
    )


def test_fold_is_skipped_for_a_rule_with_a_fallback() -> None:
    rule = "Mo-Su 10:00-18:00; Mo 09:00-10:00 || Tu off"
    assert _folded_spans(rule, _SUNDAY) is None
    # the library answer is used instead
    assert day_hours(rule, _SUNDAY) == DayHours("open", (("10:00", "18:00"),))
    assert is_open(rule, datetime(2026, 12, 13, 11, 0)) is True


def test_a_quoted_double_bar_is_not_a_fallback() -> None:
    rule = 'Mo 10:00-12:00 "a||b"; Tu 10:00-12:00'
    assert _folded_spans(rule, _SUNDAY) == []
    assert day_hours(rule, _SUNDAY) == DayHours("closed")
    assert day_hours(rule, date(2026, 12, 15)) == DayHours("open", (("10:00", "12:00"),))


@pytest.mark.parametrize(
    "rule", ["Mo 10:00-12:00; xyz", "Mo 10:00-12:00;", "Mo 10:00-12:00; Tu unknown"]
)
def test_fold_gives_up_when_a_group_does_not_parse_or_is_unknown(rule: str) -> None:
    assert _folded_spans(rule, date(2026, 12, 15)) is None
    assert day_hours(rule, date(2026, 12, 15)) == DayHours("unknown")
    assert is_open(rule, datetime(2026, 12, 15, 10, 30)) is None


def test_fold_still_answers_days_a_readable_group_decides() -> None:
    rule = "Mo 10:00-12:00; Tu unknown"
    assert day_hours(rule, date(2026, 12, 14)) == DayHours("open", (("10:00", "12:00"),))
    assert day_hours(rule, _SUNDAY) == DayHours("closed")


def test_fold_is_skipped_for_a_single_group() -> None:
    rule = "Fr,Sa 17:00-02:00"
    assert _folded_spans(rule, _SUNDAY) is None
    # the library still carries the spill past midnight
    assert day_hours(rule, _SUNDAY) == DayHours("open", (("00:00", "02:00"),))
    assert is_open(rule, datetime(2026, 12, 13, 1, 0)) is True


def test_fold_keeps_the_spill_when_a_later_group_names_other_days() -> None:
    rule = "Fr,Sa 17:00-02:00; Mo 10:00-12:00"
    assert _folded_spans(rule, _SUNDAY) == [_span(_SUNDAY, (0, 0), (2, 0))]
    assert day_hours(rule, _SUNDAY) == DayHours("open", (("00:00", "02:00"),))
    assert is_open(rule, datetime(2026, 12, 13, 1, 59)) is True
    assert is_open(rule, datetime(2026, 12, 13, 2, 0)) is False


def test_fold_lets_a_later_off_group_replace_the_spill_of_its_date() -> None:
    rule = "Fr,Sa 17:00-02:00; Su off"
    assert _folded_spans(rule, _SUNDAY) == []
    assert day_hours(rule, _SUNDAY) == DayHours("closed")
    assert opening_state(rule, _SUNDAY) == "closed"
    assert is_open(rule, datetime(2026, 12, 13, 1, 0)) is False
    # Saturday itself is untouched
    assert day_hours(rule, _SATURDAY) == DayHours("open", (("00:00", "02:00"), ("17:00", "24:00")))


def test_fold_lets_an_earlier_off_group_keep_a_later_spill() -> None:
    rule = "Su off; Fr,Sa 17:00-02:00"
    assert _folded_spans(rule, _SUNDAY) == [_span(_SUNDAY, (0, 0), (2, 0))]
    assert opening_state(rule, _SUNDAY) == "open"


def test_fold_closes_the_whole_date_for_a_later_off_group_of_a_weekday() -> None:
    rule = "Mo-Su 10:00-18:00; Mo off; Tu 09:00-10:00"
    assert day_hours(rule, date(2026, 12, 14)) == DayHours("closed")
    assert day_hours(rule, date(2026, 12, 15)) == DayHours("open", (("09:00", "10:00"),))
    assert day_hours(rule, _SUNDAY) == DayHours("open", (("10:00", "18:00"),))


def test_ph_off_on_a_holiday_removes_the_spill_into_that_date() -> None:
    rule = "Fr,Sa 17:00-02:00; PH off"
    night = datetime(2026, 12, 13, 0, 30)
    assert _folded_spans(rule, _SUNDAY) == [_span(_SUNDAY, (0, 0), (2, 0))]
    assert day_hours(rule, _SUNDAY) == DayHours("open", (("00:00", "02:00"),))
    assert is_open(rule, night) is True
    # on a holiday Sunday 'PH off' becomes 'Su off' and replaces the spill
    assert day_hours(rule, _SUNDAY, holiday=True) == DayHours("closed")
    assert opening_state(rule, _SUNDAY, holiday=True) == "closed"
    assert is_open(rule, night, holiday=True) is False


def test_ph_off_on_a_holiday_closes_a_plain_day_and_keeps_other_days() -> None:
    rule = "Mo-Su 10:00-18:00; PH off"
    assert day_hours(rule, date(2026, 12, 14), holiday=True) == DayHours("closed")
    assert day_hours(rule, date(2026, 12, 14)) == DayHours("open", (("10:00", "18:00"),))
    assert is_open(rule, datetime(2026, 12, 14, 12, 0), holiday=True) is False
    assert is_open(rule, datetime(2026, 12, 14, 12, 0)) is True
