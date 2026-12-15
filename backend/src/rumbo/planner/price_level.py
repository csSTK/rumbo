"""Price level per country from the bundled World Bank data (price_levels.json).

Tier 1 (cheapest) .. 4 (most expensive) by quartile of the PPP price level ratio. Offline data
refreshed by hand with `backend/scripts/refresh_price_levels.py`; no network at runtime.
"""

import json
from functools import cache
from pathlib import Path
from typing import Any

_PATH = Path(__file__).with_name("price_levels.json")


@cache
def _countries() -> dict[str, Any]:
    data = json.loads(_PATH.read_text(encoding="utf-8"))
    countries: dict[str, Any] = data["countries"]
    return countries


def _entry(country_code: str | None) -> dict[str, Any] | None:
    if not country_code:
        return None
    return _countries().get(country_code.strip().upper())


def price_tier(country_code: str | None) -> int | None:
    entry = _entry(country_code)
    return int(entry["tier"]) if entry else None


def price_ratio(country_code: str | None) -> float | None:
    entry = _entry(country_code)
    return float(entry["ratio"]) if entry else None
