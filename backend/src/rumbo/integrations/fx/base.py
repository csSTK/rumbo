from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from typing import Protocol


class FxFetchError(Exception):
    """Fetching or parsing exchange rates failed (network, non-200, malformed payload)."""


@dataclass(frozen=True)
class DailyRates:
    """One publication: units of each currency per 1 EUR on `rate_date`."""

    rate_date: date
    rates: dict[str, Decimal]


class RateSource(Protocol):
    async def fetch_daily(self) -> DailyRates:
        """Latest published daily rates. Raises `FxFetchError` on any failure."""
        ...

    async def fetch_history(self) -> list[DailyRates]:
        """Roughly the last 90 days of daily rates. Raises `FxFetchError` on any failure."""
        ...
