import re
import xml.etree.ElementTree as ET
from datetime import date
from decimal import Decimal, InvalidOperation

import httpx

from rumbo.integrations.fx.base import DailyRates, FxFetchError

ECB_DAILY_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml"
ECB_HISTORY_URL = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-hist-90d.xml"
MAX_DAILY_BYTES = 1_000_000
MAX_HISTORY_BYTES = 5_000_000
_NS = "{http://www.ecb.int/vocabulary/2002-08-01/eurofxref}"
_CURRENCY = re.compile(r"^[A-Z]{3}$")
_ENCODING = re.compile(rb"""^<\?xml[^>]*?encoding\s*=\s*["']([^"']+)["']""")


class EcbClient:
    """ECB euro foreign exchange reference rates (published once per TARGET working day)."""

    def __init__(
        self, *, transport: httpx.AsyncBaseTransport | None = None, timeout: float = 10
    ) -> None:
        self._transport = transport
        self._timeout = timeout

    async def fetch_daily(self) -> DailyRates:
        days = _parse(await self._get(ECB_DAILY_URL, MAX_DAILY_BYTES))
        if len(days) != 1:
            raise FxFetchError("ECB payload must hold exactly one date")
        return days[0]

    async def fetch_history(self) -> list[DailyRates]:
        """The last ~90 days of daily rates (newest first), parsed as strictly as the daily feed."""
        return _parse(await self._get(ECB_HISTORY_URL, MAX_HISTORY_BYTES))

    async def _get(self, url: str, max_bytes: int) -> bytes:
        try:
            async with httpx.AsyncClient(
                transport=self._transport, timeout=self._timeout, follow_redirects=False
            ) as http:
                response = await http.get(url)
        except httpx.HTTPError as exc:
            raise FxFetchError(f"ECB request failed: {type(exc).__name__}") from exc
        if response.status_code != 200:
            raise FxFetchError(f"ECB returned HTTP {response.status_code}")
        if len(response.content) > max_bytes:
            raise FxFetchError("ECB response too large")
        return response.content


def parse_daily(payload: bytes) -> DailyRates:
    days = _parse(payload)
    if len(days) != 1:
        raise FxFetchError("ECB payload must hold exactly one date")
    return days[0]


def _require_utf8(payload: bytes) -> bytes:
    """The DTD check below is byte-level, so only ASCII-compatible UTF-8 may reach the parser.

    UTF-16/32 (with or without BOM) would hide `<!DOCTYPE` from it.
    """
    if payload.startswith(b"\xef\xbb\xbf"):
        payload = payload[3:]
    if payload.startswith((b"\xff\xfe", b"\xfe\xff")) or b"\x00" in payload:
        raise FxFetchError("ECB payload is not UTF-8")
    declared = _ENCODING.match(payload)
    if declared and declared.group(1).lower() != b"utf-8":
        raise FxFetchError("ECB payload is not UTF-8")
    try:
        payload.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise FxFetchError("ECB payload is not UTF-8") from exc
    return payload


def _parse(payload: bytes) -> list[DailyRates]:
    """Strictly parse the eurofxref XML; anything unexpected is an `FxFetchError`."""
    payload = _require_utf8(payload)
    # The feed never has a DTD; refusing one rules out entity expansion tricks.
    upper = payload.upper()
    if b"<!DOCTYPE" in upper or b"<!ENTITY" in upper:
        raise FxFetchError("ECB payload contains a DTD")
    try:
        root = ET.fromstring(payload)  # noqa: S314  (UTF-8 only, DTDs rejected above, size capped)
    except ET.ParseError as exc:
        raise FxFetchError("ECB payload is not valid XML") from exc
    outer = root.findall(f"{_NS}Cube")
    if len(outer) != 1:
        raise FxFetchError("ECB payload has no rate container")
    result: list[DailyRates] = []
    seen: set[date] = set()
    for day in outer[0].findall(f"{_NS}Cube"):
        try:
            rate_date = date.fromisoformat(day.get("time", ""))
        except ValueError as exc:
            raise FxFetchError("ECB payload has an invalid date") from exc
        if rate_date in seen:
            raise FxFetchError("ECB payload has a duplicate date")
        seen.add(rate_date)
        result.append(DailyRates(rate_date, _parse_rates(day)))
    if not result:
        raise FxFetchError("ECB payload has no dates")
    return result


def _parse_rates(day: ET.Element) -> dict[str, Decimal]:
    rates: dict[str, Decimal] = {}
    for node in day.findall(f"{_NS}Cube"):
        currency = node.get("currency", "")
        if not _CURRENCY.match(currency) or currency in rates:
            raise FxFetchError("ECB payload has an invalid or duplicate currency")
        try:
            rate = Decimal(node.get("rate", ""))
        except InvalidOperation as exc:
            raise FxFetchError("ECB payload has an invalid rate") from exc
        if not rate.is_finite() or rate <= 0:
            raise FxFetchError("ECB payload has a non-positive rate")
        rates[currency] = rate
    if not rates:
        raise FxFetchError("ECB payload has no rates")
    return rates
