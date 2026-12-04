import logging
import re
import unicodedata
from datetime import date
from typing import Annotated

import httpx
from fastapi import Depends
from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError

from rumbo.config import Settings, get_settings
from rumbo.integrations.country import UNKNOWN_COUNTRY
from rumbo.integrations.daily_cap import DailyCap, shared_cap
from rumbo.integrations.holidays.base import HolidayError, PublicHoliday

logger = logging.getLogger(__name__)

USER_AGENT = "Rumbo/0.1 (self-hosted trip planner; holidays)"
MAX_NAME_LENGTH = 120
_COUNTRY = re.compile(r"[A-Za-z]{2}")


class _Row(BaseModel):
    """One Nager.Date row; only the fields we use. Untrusted provider data."""

    model_config = ConfigDict(populate_by_name=True)

    date: date
    local_name: str = Field(alias="localName")
    name: str
    is_global: bool = Field(alias="global")


_ROWS = TypeAdapter(list[_Row])


def _clean(text: str) -> str:
    """Drop control and format characters (incl. newlines), trim and truncate."""
    kept = "".join(c for c in text if unicodedata.category(c)[0] != "C")
    return kept.strip()[:MAX_NAME_LENGTH].strip()


class NagerHolidaySource:
    """Nager.Date public holidays (keyless). Every request takes one from the daily cap."""

    def __init__(
        self,
        url: str,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        timeout: float = 10,
        daily_cap: DailyCap | None = None,
    ) -> None:
        self._url = url.rstrip("/")
        self._transport = transport
        self._timeout = timeout
        self._daily_cap = daily_cap or DailyCap(2**31)

    async def fetch(self, country: str, year: int) -> list[PublicHoliday]:
        if not isinstance(country, str) or not _COUNTRY.fullmatch(country):
            return []
        code = country.upper()
        if code == UNKNOWN_COUNTRY:
            return []
        if not 1 <= year <= 9999:
            raise ValueError("invalid year")
        if not self._daily_cap.take():
            raise HolidayError("Holiday provider daily limit reached")
        try:
            async with httpx.AsyncClient(
                transport=self._transport, timeout=self._timeout, headers={"User-Agent": USER_AGENT}
            ) as client:
                response = await client.get(f"{self._url}/api/v3/PublicHolidays/{year}/{code}")
        except httpx.TimeoutException:
            raise HolidayError("Holiday provider timed out") from None
        except httpx.HTTPError as exc:
            logger.warning("Nager.Date request failed: %s", type(exc).__name__)
            raise HolidayError("Holiday provider unavailable") from None
        if response.status_code in (httpx.codes.NOT_FOUND, httpx.codes.NO_CONTENT):
            return []
        if response.status_code != httpx.codes.OK:
            logger.warning("Nager.Date returned status %s", response.status_code)
            raise HolidayError("Holiday provider unavailable")
        try:
            rows = _ROWS.validate_json(response.content)
        except ValidationError:
            raise HolidayError("Holiday provider returned an invalid response") from None
        out: list[PublicHoliday] = []
        for row in rows:
            if not row.is_global:
                continue
            name, local_name = _clean(row.name), _clean(row.local_name)
            if not name and not local_name:
                continue
            out.append(PublicHoliday(row.date, local_name or name, name or local_name))
        return out


def get_holiday_source(settings: Annotated[Settings, Depends(get_settings)]) -> NagerHolidaySource:
    """FastAPI dependency (override in tests)."""
    return NagerHolidaySource(
        settings.holidays_url, daily_cap=shared_cap("holidays", settings.holidays_daily_cap)
    )
