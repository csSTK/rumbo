import ast
import json
import statistics
from pathlib import Path

import pytest

from rumbo.planner import price_level
from rumbo.planner.price_level import price_ratio, price_tier

_BUNDLED = json.loads((Path(price_level.__file__).parent / "price_levels.json").read_text("utf-8"))
_FRONTEND = Path(__file__).resolve().parents[3] / "frontend/src/shared/priceLevel/priceLevels.json"


def test_quartiles_recomputed_from_bundled_ratios_match() -> None:
    ratios = [c["ratio"] for c in _BUNDLED["countries"].values()]
    q1, q2, q3 = statistics.quantiles(ratios, n=4, method="inclusive")
    stored = _BUNDLED["quartiles"]
    assert stored == {"q1": round(q1, 4), "q2": round(q2, 4), "q3": round(q3, 4)}


def test_every_stored_tier_matches_independent_computation() -> None:
    q = _BUNDLED["quartiles"]
    for code, entry in _BUNDLED["countries"].items():
        r = entry["ratio"]
        expected = 1 if r <= q["q1"] else 2 if r <= q["q2"] else 3 if r <= q["q3"] else 4
        assert entry["tier"] == expected, code
        assert price_tier(code) == expected


def test_boundary_ratios_take_the_lower_tier() -> None:
    q = _BUNDLED["quartiles"]
    for name, tier in (("q1", 1), ("q2", 2), ("q3", 3)):
        on_cut = [c for c, e in _BUNDLED["countries"].items() if e["ratio"] == q[name]]
        for code in on_cut:
            assert price_tier(code) == tier


def test_only_iso_alpha2_countries_without_aggregates() -> None:
    for code in _BUNDLED["countries"]:
        assert len(code) == 2 and code.isupper() and code.isalpha()
    for aggregate in ("1W", "EU", "XD"):
        assert aggregate not in _BUNDLED["countries"]


def test_bundled_metadata_and_frontend_copy_identical() -> None:
    assert _BUNDLED["indicator"] == "PA.NUS.PPPC.RF"
    assert _BUNDLED["attribution"] == "World Bank, CC BY 4.0"
    assert _BUNDLED["source_url"]
    assert all(isinstance(e["year"], int) for e in _BUNDLED["countries"].values())
    backend_file = Path(price_level.__file__).parent / "price_levels.json"
    assert backend_file.read_bytes() == _FRONTEND.read_bytes()


def test_lookup_normalises_case_and_returns_ratio() -> None:
    code = next(iter(_BUNDLED["countries"]))
    assert price_tier(code.lower()) == price_tier(code)
    assert price_ratio(code.lower()) == _BUNDLED["countries"][code]["ratio"]
    assert isinstance(price_ratio(code), float)


@pytest.mark.parametrize("code", [None, "", "ZZ", "QQ", "usa", "  "])
def test_unknown_codes_give_none(code: str | None) -> None:
    assert price_tier(code) is None
    assert price_ratio(code) is None


def test_module_imports_no_http_client() -> None:
    tree = ast.parse(Path(price_level.__file__).read_text("utf-8"))
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names |= {a.name.split(".")[0] for a in node.names}
        elif isinstance(node, ast.ImportFrom) and node.module:
            names.add(node.module.split(".")[0])
    assert not names & {"httpx", "requests", "aiohttp", "urllib"}
