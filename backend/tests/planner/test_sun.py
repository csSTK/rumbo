import json
from datetime import date
from pathlib import Path
from zoneinfo import ZoneInfo

import pytest

from rumbo.planner.sun import sun_times

_FIXTURE = json.loads((Path(__file__).parent / "sun_reference.json").read_text())
CASES = _FIXTURE["cases"]


def _minutes(value: str) -> int:
    hour, minute = value.split(":")
    return int(hour) * 60 + int(minute)


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_matches_reference(case: dict) -> None:  # type: ignore[type-arg]
    day = date.fromisoformat(case["date"])
    result = sun_times(case["lat"], case["lon"], day, case["zone"])
    assert result.polar == case["polar"]
    for field in ("sunrise", "sunset"):
        expected = case[field]
        actual = getattr(result, field)
        if expected is None:
            assert actual is None
            continue
        assert actual is not None
        assert actual.tzinfo is not None
        assert actual.utcoffset() == actual.astimezone(ZoneInfo(case["zone"])).utcoffset()
        assert actual.date() == day
        local = actual.astimezone(ZoneInfo(case["zone"]))
        assert abs(local.hour * 60 + local.minute - _minutes(expected)) <= 1


def test_fixture_has_source_and_required_cases() -> None:
    assert "NOAA" in _FIXTURE["source"]
    assert {c["polar"] for c in CASES} >= {None, "day", "night"}


def test_munich_dst_day_uses_summer_offset() -> None:
    result = sun_times(48.137, 11.575, date(2026, 3, 29), "Europe/Berlin")
    assert result.sunrise is not None and result.sunset is not None
    assert result.sunrise.utcoffset().total_seconds() == 2 * 3600  # type: ignore[union-attr]
    assert result.sunset.utcoffset().total_seconds() == 2 * 3600  # type: ignore[union-attr]


def test_kiritimati_uses_local_date() -> None:
    day = date(2026, 1, 15)
    result = sun_times(1.87, -157.36, day, "Pacific/Kiritimati")
    assert result.sunrise is not None and result.sunset is not None
    zone = ZoneInfo("Pacific/Kiritimati")
    assert result.sunrise.astimezone(zone).date() == day
    assert result.sunset.astimezone(zone).date() == day
