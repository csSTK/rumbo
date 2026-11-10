import logging
import math
import time
from collections.abc import Callable
from datetime import date
from typing import Annotated, Any

import httpx
from fastapi import Depends

from rumbo.config import Settings, get_settings
from rumbo.integrations.weather.base import (
    DailyForecast,
    LonLat,
    WeatherError,
    WeatherRateLimitedError,
    WeatherTimeoutError,
)
from rumbo.integrations.weather.cache import TtlCache

logger = logging.getLogger(__name__)

USER_AGENT = "Rumbo/0.1 (self-hosted trip planner; weather)"
MAX_DAYS = 16
CACHE_TTL_SECONDS = 3 * 3600
CACHE_SIZE = 500
_DAILY = (
    "weather_code",
    "temperature_2m_max",
    "temperature_2m_min",
    "precipitation_sum",
    "precipitation_probability_max",
    "wind_gusts_10m_max",
)

# Shared by the per-request clients made in get_weather_source.
_shared_cache: TtlCache[list[DailyForecast]] = TtlCache(CACHE_TTL_SECONDS, CACHE_SIZE)


class OpenMeteoClient:
    """Open-Meteo daily forecast source. Keyless; successful answers are cached for 3 hours."""

    def __init__(
        self,
        url: str,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        timeout: float = 10,
        clock: Callable[[], float] = time.monotonic,
        cache_size: int = CACHE_SIZE,
        cache: TtlCache[list[DailyForecast]] | None = None,
    ) -> None:
        self._url = url
        self._transport = transport
        self._timeout = timeout
        self._cache = cache or TtlCache(CACHE_TTL_SECONDS, cache_size, clock)

    async def forecast(self, point: LonLat, start: date, end: date) -> list[DailyForecast]:
        lon, lat = _coord(point)
        if end < start or (end - start).days >= MAX_DAYS:
            raise ValueError(f"date range must span 1 to {MAX_DAYS} days")
        key = (round(lat, 2), round(lon, 2), start, end)
        cached = self._cache.get(key)
        if cached is not None:
            return list(cached)
        days = await self._fetch(round(lat, 2), round(lon, 2), start, end)
        self._cache.set(key, days)
        return list(days)

    async def _fetch(self, lat: float, lon: float, start: date, end: date) -> list[DailyForecast]:
        params = {
            "latitude": f"{lat}",
            "longitude": f"{lon}",
            "daily": ",".join(_DAILY),
            "timezone": "auto",
            "start_date": start.isoformat(),
            "end_date": end.isoformat(),
        }
        try:
            async with httpx.AsyncClient(
                transport=self._transport, timeout=self._timeout, headers={"User-Agent": USER_AGENT}
            ) as client:
                response = await client.get(self._url, params=params)
        except httpx.TimeoutException:
            raise WeatherTimeoutError("Weather provider timed out") from None
        except httpx.HTTPError as exc:
            logger.warning("Open-Meteo request failed: %s", type(exc).__name__)
            raise WeatherError("Weather provider unavailable") from None
        if response.status_code == httpx.codes.TOO_MANY_REQUESTS:
            raise WeatherRateLimitedError(
                "Weather provider rate limit reached", _retry_after(response)
            )
        if response.status_code != httpx.codes.OK:
            logger.warning("Open-Meteo returned status %s", response.status_code)
            raise WeatherError("Weather provider unavailable")
        try:
            daily = response.json()["daily"]
            times = daily["time"]
            if not isinstance(times, list):
                raise TypeError
        except (ValueError, KeyError, TypeError, AttributeError):
            raise WeatherError("Weather provider returned an invalid response") from None
        out = (_parse_day(daily, i, t) for i, t in enumerate(times))
        return [d for d in out if d is not None]


def _retry_after(response: httpx.Response) -> int | None:
    value = response.headers.get("Retry-After", "")
    return int(value) if value.isascii() and value.isdigit() else None


def _coord(point: LonLat) -> LonLat:
    lon, lat = float(point[0]), float(point[1])
    if not (math.isfinite(lon) and math.isfinite(lat) and -180 <= lon <= 180 and -90 <= lat <= 90):
        raise ValueError("invalid coordinate")
    return lon, lat


def _num(daily: dict[str, Any], key: str, i: int) -> float | None:
    """Untrusted provider data: wrong types, short arrays and non-finite numbers become None."""
    series = daily.get(key)
    if not isinstance(series, list) or i >= len(series):
        return None
    value = series[i]
    if isinstance(value, bool) or not isinstance(value, int | float) or not math.isfinite(value):
        return None
    return float(value)


def _parse_day(daily: dict[str, Any], i: int, raw_date: Any) -> DailyForecast | None:
    try:
        day = date.fromisoformat(raw_date)
    except (TypeError, ValueError):
        return None
    code = _num(daily, "weather_code", i)
    prob = _num(daily, "precipitation_probability_max", i)
    return DailyForecast(
        date=day,
        weather_code=int(code) if code is not None else None,
        temp_max=_num(daily, "temperature_2m_max", i),
        temp_min=_num(daily, "temperature_2m_min", i),
        precipitation_mm=_num(daily, "precipitation_sum", i),
        precipitation_probability=int(prob) if prob is not None else None,
        wind_gusts_kmh=_num(daily, "wind_gusts_10m_max", i),
    )


def get_weather_source(settings: Annotated[Settings, Depends(get_settings)]) -> OpenMeteoClient:
    """FastAPI dependency (override in tests)."""
    return OpenMeteoClient(
        settings.open_meteo_url, timeout=settings.open_meteo_timeout, cache=_shared_cache
    )
