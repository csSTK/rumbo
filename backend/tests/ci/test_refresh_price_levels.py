import importlib.util
import json
import statistics
import sys
from pathlib import Path
from typing import Any

import pytest

_spec = importlib.util.spec_from_file_location(
    "refresh_price_levels",
    Path(__file__).resolve().parents[2] / "scripts" / "refresh_price_levels.py",
)
assert _spec and _spec.loader
mod = importlib.util.module_from_spec(_spec)
sys.modules["refresh_price_levels"] = mod
_spec.loader.exec_module(mod)


def _row(iso3: str, year: int, value: float | None) -> dict[str, Any]:
    return {
        "variable": [
            {"concept": "Country", "id": iso3, "value": iso3},
            {"concept": "Time", "id": f"YR{year}", "value": str(year)},
            {"concept": "Series", "id": "PA.NUS.PPPC.RF", "value": "x"},
        ],
        "value": value,
    }


def _country(iso3: str, iso2: str, region: str = "EUR") -> dict[str, Any]:
    return {"id": iso3, "iso2Code": iso2, "name": iso3, "region": {"id": region}}


COUNTRIES = [
    _country("AAA", "AA"),
    _country("BBB", "BB"),
    _country("CCC", "CC"),
    _country("DDD", "DD"),
    _country("EEE", "EE"),
    _country("NAM", "NA"),  # Namibia: iso2 'NA' must not be mistaken for the region
    _country("WLD", "1W", "NA"),  # aggregate
    _country("EUU", "EU", "NA"),  # aggregate with a two-letter code
    _country("XKX", ""),  # no iso2 code
]
ROWS = [
    _row("AAA", 2023, 0.2),
    _row("AAA", 2024, None),  # null latest year falls back to 2023
    _row("BBB", 2024, 0.4),
    _row("BBB", 2022, 0.1),  # older value is ignored
    _row("CCC", 2024, 0.6),
    _row("DDD", 2024, 0.8),
    _row("EEE", 2024, 1.0),
    _row("NAM", 2024, 0.5),
    _row("WLD", 2024, 0.9),
    _row("EUU", 2024, 1.1),
    _row("XKX", 2024, 0.3),
    _row("ZZZ", 2024, 0.3),  # not in the metadata
]


def _build() -> dict[str, Any]:
    return mod.build_dataset(ROWS, COUNTRIES, generated="2026-12-12")


def test_keeps_real_countries_only() -> None:
    data = _build()
    assert sorted(data["countries"]) == ["AA", "BB", "CC", "DD", "EE", "NA"]


def test_null_latest_year_falls_back_to_earlier_year() -> None:
    entry = _build()["countries"]["AA"]
    assert entry["ratio"] == 0.2
    assert entry["year"] == 2023


def test_latest_non_null_year_wins_over_older() -> None:
    entry = _build()["countries"]["BB"]
    assert (entry["ratio"], entry["year"]) == (0.4, 2024)


def test_quartiles_and_tiers_with_value_on_cut_point() -> None:
    data = _build()
    ratios = sorted([0.2, 0.4, 0.6, 0.8, 1.0, 0.5])
    q1, q2, q3 = statistics.quantiles(ratios, n=4, method="inclusive")
    assert data["quartiles"] == {"q1": round(q1, 4), "q2": round(q2, 4), "q3": round(q3, 4)}
    tiers = {k: v["tier"] for k, v in data["countries"].items()}
    for code, entry in data["countries"].items():
        r = entry["ratio"]
        expected = 1 if r <= q1 else 2 if r <= q2 else 3 if r <= q3 else 4
        assert tiers[code] == expected


def test_value_exactly_on_cut_point_takes_the_lower_tier() -> None:
    # 5 values: inclusive quartiles are the 2nd, 3rd and 4th value, so values sit on the cuts
    values = {"AAA": 1, "BBB": 2, "CCC": 3, "DDD": 4, "EEE": 5}
    rows = [_row(c, 2024, v) for c, v in values.items()]
    data = mod.build_dataset(rows, COUNTRIES, generated="2026-12-12")
    assert data["quartiles"] == {"q1": 2.0, "q2": 3.0, "q3": 4.0}
    assert [data["countries"][c]["tier"] for c in ["AA", "BB", "CC", "DD", "EE"]] == [1, 1, 2, 3, 4]


def test_metadata_fields() -> None:
    data = _build()
    assert data["indicator"] == "PA.NUS.PPPC.RF"
    assert data["attribution"] == "World Bank, CC BY 4.0"
    assert data["generated"] == "2026-12-12"
    assert data["source_url"].startswith("https://")
    assert "source 57" in data["source_version"]
    assert "version 202512" in data["source_version"]
    assert data["license"]


def test_main_writes_two_identical_stable_files(tmp_path: Path) -> None:
    out1, out2 = tmp_path / "a" / "p.json", tmp_path / "b" / "p.json"
    mod.main([str(out1), str(out2)], fetch=lambda: (ROWS, COUNTRIES), today="2026-12-12")
    first = out1.read_bytes()
    assert first == out2.read_bytes()
    assert first.endswith(b"\n")
    assert json.loads(first)["countries"]["NA"]["ratio"] == 0.5
    mod.main([str(out1), str(out2)], fetch=lambda: (ROWS, COUNTRIES), today="2026-12-12")
    assert out1.read_bytes() == first


def test_refuses_empty_fetch(tmp_path: Path) -> None:
    out = tmp_path / "p.json"
    with pytest.raises(SystemExit):
        mod.main([str(out), str(out)], fetch=lambda: ([], COUNTRIES), today="2026-12-12")
    assert not out.exists()
