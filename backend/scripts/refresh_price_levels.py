"""Regenerate the bundled World Bank price levels (run by hand, never at runtime).

Usage (from backend/): uv run python scripts/refresh_price_levels.py

Indicator PA.NUS.PPPC.RF (price level ratio of PPP conversion factor (GDP) to market exchange
rate, CC BY 4.0). The indicator is archived in live WDI, so the values are read from the WDI
Database Archives (source 57), pinned to one version that is recorded as `source_version`.
Real countries only (ISO alpha-2 code present, region not 'NA'), latest non-null year per
country, quartile cut points over all kept ratios. The same JSON goes to the backend and the
frontend.
"""

import json
import statistics
import sys
import urllib.request
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

INDICATOR = "PA.NUS.PPPC.RF"
SOURCE_ID = 57
SOURCE_VERSION = "202512"
API = "https://api.worldbank.org/v2"
SERIES_URL = (
    f"{API}/sources/{SOURCE_ID}/country/all/series/{INDICATOR}/version/{SOURCE_VERSION}"
    "?format=json&per_page=20000"
)
COUNTRIES_URL = f"{API}/country?format=json&per_page=400"
SOURCE_URL = f"https://data.worldbank.org/indicator/{INDICATOR}"

ROOT = Path(__file__).resolve().parents[2]
OUTPUTS = (
    ROOT / "backend/src/rumbo/planner/price_levels.json",
    ROOT / "frontend/src/shared/priceLevel/priceLevels.json",
)

Fetch = Callable[[str], Any]


def fetch_json(url: str) -> Any:
    with urllib.request.urlopen(url, timeout=60) as resp:  # noqa: S310 - fixed https URLs
        return json.load(resp)


def real_countries(meta: Any) -> dict[str, str]:
    """ISO3 -> ISO2 for real countries (no aggregates such as WLD or EUU)."""
    out: dict[str, str] = {}
    for c in meta[1]:
        iso2 = c.get("iso2Code") or ""
        if len(iso2) == 2 and (c.get("region") or {}).get("id") != "NA":
            out[c["id"]] = iso2.upper()
    return out


def latest_values(series: Any) -> dict[str, tuple[int, float]]:
    """ISO3 -> (year, ratio) of the latest non-null year."""
    best: dict[str, tuple[int, float]] = {}
    for row in series["source"]["data"]:
        value = row.get("value")
        if value is None:
            continue
        ids = {v["concept"]: v["id"] for v in row["variable"]}
        year = int(ids["Time"].removeprefix("YR"))
        iso3 = ids["Country"]
        if iso3 not in best or year > best[iso3][0]:
            best[iso3] = (year, float(value))
    return best


def tier_of(ratio: float, q1: float, q2: float, q3: float) -> int:
    if ratio <= q1:
        return 1
    if ratio <= q2:
        return 2
    if ratio <= q3:
        return 3
    return 4


def build(fetch: Fetch, today: str) -> dict[str, Any]:
    iso2_of = real_countries(fetch(COUNTRIES_URL))
    latest = latest_values(fetch(SERIES_URL))
    kept = {iso2_of[i]: v for i, v in latest.items() if i in iso2_of}
    if not kept:
        raise SystemExit("No price levels returned; refusing to write an empty file")
    q1, q2, q3 = statistics.quantiles([r for _, r in kept.values()], n=4)
    return {
        "indicator": INDICATOR,
        "source_url": SOURCE_URL,
        "source_version": f"WDI Database Archives (source {SOURCE_ID}) {SOURCE_VERSION}",
        "attribution": "World Bank, CC BY 4.0",
        "license": "CC BY 4.0",
        "generated": today,
        "quartiles": {"q1": q1, "q2": q2, "q3": q3},
        "countries": {
            code: {"ratio": ratio, "year": year, "tier": tier_of(ratio, q1, q2, q3)}
            for code, (year, ratio) in kept.items()
        },
    }


def render(data: dict[str, Any]) -> str:
    return json.dumps(data, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def write(data: dict[str, Any], outputs: tuple[Path, ...] = OUTPUTS) -> None:
    text = render(data)
    for path in outputs:
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")


def main() -> int:
    data = build(fetch_json, datetime.now(UTC).date().isoformat())
    write(data)
    print(f"Wrote {len(data['countries'])} countries to {len(OUTPUTS)} files")
    return 0


if __name__ == "__main__":
    sys.exit(main())
