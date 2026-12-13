"""Refresh the bundled World Bank price levels. Run by hand, never at runtime.

Usage (from backend/): uv run python scripts/refresh_price_levels.py [backend_out frontend_out]

Fetches the indicator PA.NUS.PPPC.RF (price level ratio of the PPP conversion factor (GDP) to
the market exchange rate, base country USA, CC BY 4.0) and the country metadata from
api.worldbank.org/v2. The indicator is no longer served by the live WDI source, so it is read
from the WDI Database Archives (source 57) at a pinned version that still carries it. Real
countries only (an iso2Code and a region other than 'NA', so no aggregates like WLD or EUU), the
latest non-null year per country, quartile cut points over the kept ratios, and the same JSON
(sorted keys, 2-space indent) in both output files:

- backend/src/rumbo/planner/price_levels.json (read by planner/price_level.py)
- frontend/src/shared/priceLevel/priceLevels.json

Tier 1..4 = ratio <= q1 / <= q2 / <= q3 / above. Ratios and cut points are rounded to 4 decimals.
"""

import json
import re
import statistics
import sys
import urllib.request
from collections.abc import Callable
from datetime import date
from pathlib import Path
from typing import Any

INDICATOR = "PA.NUS.PPPC.RF"
ARCHIVE_SOURCE = 57
ARCHIVE_VERSION = "202512"
API = "https://api.worldbank.org/v2"
SOURCE_URL = "https://data.worldbank.org/indicator/PA.NUS.PPPC.RF"
SOURCE_VERSION = (
    f"WDI Database Archives (source {ARCHIVE_SOURCE}), version {ARCHIVE_VERSION}; "
    "no longer served by the live WDI"
)
ATTRIBUTION = "World Bank, CC BY 4.0"
LICENSE = "https://creativecommons.org/licenses/by/4.0/"
DECIMALS = 4

ROOT = Path(__file__).resolve().parents[2]
BACKEND_OUT = ROOT / "backend/src/rumbo/planner/price_levels.json"
FRONTEND_OUT = ROOT / "frontend/src/shared/priceLevel/priceLevels.json"

Fetch = Callable[[], tuple[list[dict[str, Any]], list[dict[str, Any]]]]


def _get_json(url: str) -> Any:
    if not url.startswith("https://"):
        raise ValueError("only https URLs are fetched")
    with urllib.request.urlopen(url, timeout=120) as resp:  # noqa: S310 (https checked above)
        return json.load(resp)


def fetch_worldbank() -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Return (indicator rows of the archive, country metadata rows)."""
    data = _get_json(
        f"{API}/sources/{ARCHIVE_SOURCE}/country/all/series/{INDICATOR}"
        f"/version/{ARCHIVE_VERSION}/data?format=json&per_page=50000"
    )
    rows: list[dict[str, Any]] = data["source"]["data"]
    countries = _get_json(f"{API}/country?format=json&per_page=1000")[1]
    return rows, countries


def _latest_values(rows: list[dict[str, Any]]) -> dict[str, tuple[int, float]]:
    """ISO3 -> (year, ratio) of the latest non-null year."""
    latest: dict[str, tuple[int, float]] = {}
    for row in rows:
        value = row.get("value")
        if value is None:
            continue
        ids = {v["concept"]: v["id"] for v in row["variable"]}
        match = re.fullmatch(r"YR(\d{4})", ids.get("Time", ""))
        if not match:
            continue
        year = int(match.group(1))
        iso3 = ids["Country"]
        if iso3 not in latest or year > latest[iso3][0]:
            latest[iso3] = (year, float(value))
    return latest


def build_dataset(
    rows: list[dict[str, Any]], countries: list[dict[str, Any]], generated: str
) -> dict[str, Any]:
    latest = _latest_values(rows)
    ratios: dict[str, tuple[int, float]] = {}
    for meta in countries:
        iso2 = meta.get("iso2Code") or ""
        if not re.fullmatch(r"[A-Z]{2}", iso2) or meta["region"]["id"] == "NA":
            continue
        if meta["id"] in latest:
            year, ratio = latest[meta["id"]]
            ratios[iso2] = (year, round(ratio, DECIMALS))
    if len(ratios) < 4:
        raise SystemExit(f"only {len(ratios)} countries with a ratio, refusing to write")
    cuts = statistics.quantiles([r for _, r in ratios.values()], n=4, method="inclusive")
    q1, q2, q3 = (round(c, DECIMALS) for c in cuts)

    def tier(ratio: float) -> int:
        return 1 if ratio <= q1 else 2 if ratio <= q2 else 3 if ratio <= q3 else 4

    return {
        "indicator": INDICATOR,
        "source_url": SOURCE_URL,
        "source_version": SOURCE_VERSION,
        "attribution": ATTRIBUTION,
        "license": LICENSE,
        "generated": generated,
        "quartiles": {"q1": q1, "q2": q2, "q3": q3},
        "countries": {
            iso2: {"ratio": ratio, "year": year, "tier": tier(ratio)}
            for iso2, (year, ratio) in sorted(ratios.items())
        },
    }


def main(
    argv: list[str] | None = None, fetch: Fetch = fetch_worldbank, today: str | None = None
) -> None:
    args = sys.argv[1:] if argv is None else argv
    outs = [Path(a) for a in args] if args else [BACKEND_OUT, FRONTEND_OUT]
    rows, countries = fetch()
    dataset = build_dataset(rows, countries, today or date.today().isoformat())
    text = json.dumps(dataset, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    for out in outs:
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(text, encoding="utf-8")
    print(f"wrote {len(dataset['countries'])} countries to {', '.join(map(str, outs))}")


if __name__ == "__main__":
    main()
