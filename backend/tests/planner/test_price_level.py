import json
import re
import statistics
from pathlib import Path

import pytest

from rumbo.planner import price_level
from rumbo.planner.price_level import price_ratio, price_tier

DATA = json.loads(Path(price_level.__file__).with_name("price_levels.json").read_text())


def _tier(ratio: float, q: list[float]) -> int:
    return 1 + sum(ratio > cut for cut in q)


def test_bundled_data_has_metadata_and_only_iso2_countries() -> None:
    assert DATA["indicator"] == "PA.NUS.PPPC.RF"
    assert DATA["attribution"] == "World Bank, CC BY 4.0"
    assert DATA["source_url"].startswith("https://")
    assert all(re.fullmatch(r"[A-Z]{2}", code) for code in DATA["countries"])
    assert not {"WLD", "EU", "1W"} & set(DATA["countries"])


def test_stored_quartiles_and_tiers_match_independent_computation() -> None:
    ratios = [c["ratio"] for c in DATA["countries"].values()]
    q = statistics.quantiles(ratios, n=4)
    assert [DATA["quartiles"][k] for k in ("q1", "q2", "q3")] == pytest.approx(q)
    for code, c in DATA["countries"].items():
        assert c["tier"] == _tier(c["ratio"], q), code
        assert isinstance(c["year"], int)
        assert price_tier(code) == c["tier"]
        assert price_ratio(code) == c["ratio"]


def test_boundary_values_sit_in_the_lower_tier() -> None:
    q = [DATA["quartiles"][k] for k in ("q1", "q2", "q3")]
    assert [_tier(v, q) for v in q] == [1, 2, 3]
    assert _tier(q[2] + 1e-9, q) == 4


def test_all_four_tiers_are_used() -> None:
    assert {c["tier"] for c in DATA["countries"].values()} == {1, 2, 3, 4}


def test_known_countries_are_ordered_sensibly() -> None:
    assert price_tier("TH") == 1
    assert price_tier("CH") == 4


@pytest.mark.parametrize("code", [None, "", "ZZ", "QQ", "XYZ"])
def test_unknown_codes_give_none(code: str | None) -> None:
    assert price_tier(code) is None
    assert price_ratio(code) is None


def test_lowercase_is_normalised() -> None:
    assert price_tier("de") == price_tier("DE")
    assert price_ratio(" th ") == price_ratio("TH")


def test_module_has_no_http_client_import() -> None:
    source = Path(price_level.__file__).read_text()
    assert not re.search(r"^\s*(import|from)\s+(httpx|requests|urllib|aiohttp)", source, re.M)
