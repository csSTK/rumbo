from dataclasses import dataclass
from datetime import date
from typing import Protocol


class HolidayError(Exception):
    """Holiday lookup failed. Messages are safe to show; they never contain internals."""


@dataclass(frozen=True)
class PublicHoliday:
    """One nationwide public holiday. `local_name` is in the country's language."""

    date: date
    local_name: str
    name: str


class HolidaySource(Protocol):
    async def fetch(self, country: str, year: int) -> list[PublicHoliday]:
        """Nationwide public holidays of an ISO 3166-1 alpha-2 country in a year.

        An unsupported or invalid country gives []; a provider failure raises HolidayError."""
        ...
