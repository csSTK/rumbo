import json
from datetime import date, datetime
from pathlib import Path

import pytest

from rumbo.planner.opening_hours import (
    DayHours,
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
