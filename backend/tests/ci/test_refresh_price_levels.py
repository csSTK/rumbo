import importlib.util
import json
import statistics
from pathlib import Path
from typing import Any

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "refresh_price_levels.py"
spec = importlib.util.spec_from_file_location("refresh_price_levels", SCRIPT)
assert spec and spec.loader
script = importlib.util.module_from_spec(spec)
spec.loader.exec_module(script)


def _country(iso3: str, iso2: str, region: str = "ECS") -> dict[str, Any]:
    return {"id": iso3, "iso2Code": iso2, "region": {"id": region}}


def _row(iso3: str, year: int, value: float | None) -> dict[str, Any]:
    return {
        "variable": [
            {"concept": "Country", "id": iso3},
            {"concept": "Time", "id": f"YR{year}"},
        ],
        "value": value,
    }


COUNTRIES = [
    _country("AAA", "AA"),
    _country("BBB", "BB"),
    _country("CCC", "CC"),
    _country("DDD", "DD"),
    _country("EEE", "EE"),
    _country("WLD", "1W", "NA"),
    _country("EUU", "EU", "NA"),
]
ROWS = [
    _row("AAA", 2024, 0.2),
    _row("BBB", 2024, None),  # null latest year falls back to 2023
    _row("BBB", 2023, 0.4),
    _row("CCC", 2024, 0.6),
    _row("DDD", 2024, 0.8),
    _row("EEE", 2024, 1.0),
    _row("WLD", 2024, 0.9),
    _row("EUU", 2024, 0.9),
    _row("ZZZ", 2024, 0.1),  # not in country metadata
]


def fake_fetch(url: str) -> Any:
    if url == script.COUNTRIES_URL:
        return [{"page": 1}, COUNTRIES]
    assert url == script.SERIES_URL
    return {"source": {"data": ROWS}}


def test_builds_tiers_without_aggregates_and_with_year_fallback() -> None:
    data = script.build(fake_fetch, "2026-01-01")
    assert set(data["countries"]) == {"AA", "BB", "CC", "DD", "EE"}
    assert data["countries"]["BB"] == {"ratio": 0.4, "year": 2023, "tier": 2}
    q1, q2, q3 = statistics.quantiles([0.2, 0.4, 0.6, 0.8, 1.0], n=4)
    assert data["quartiles"] == {"q1": q1, "q2": q2, "q3": q3}
    assert data["attribution"] == "World Bank, CC BY 4.0"
    assert data["indicator"] == "PA.NUS.PPPC.RF"
    assert data["generated"] == "2026-01-01"


def test_value_exactly_on_a_cut_point_goes_to_the_lower_tier() -> None:
    assert script.tier_of(1.0, 1.0, 2.0, 3.0) == 1
    assert script.tier_of(2.0, 1.0, 2.0, 3.0) == 2
    assert script.tier_of(3.0, 1.0, 2.0, 3.0) == 3
    assert script.tier_of(3.01, 1.0, 2.0, 3.0) == 4


def test_writes_byte_identical_files(tmp_path: Path) -> None:
    data = script.build(fake_fetch, "2026-01-01")
    outs = (tmp_path / "a" / "x.json", tmp_path / "b" / "y.json")
    script.write(data, outs)
    assert outs[0].read_bytes() == outs[1].read_bytes()
    assert json.loads(outs[0].read_text()) == data
    assert outs[0].read_text() == script.render(data)


def test_committed_files_are_byte_identical() -> None:
    for_backend, for_frontend = script.OUTPUTS
    assert for_backend.read_bytes() == for_frontend.read_bytes()
