from dataclasses import dataclass
from datetime import date
from typing import Protocol

LonLat = tuple[float, float]


class WeatherError(Exception):
    """Weather lookup failed. Messages are safe to show; they never contain internals."""


class WeatherTimeoutError(WeatherError):
    """The provider or the connection timed out."""


class WeatherRateLimitedError(WeatherError):
    def __init__(self, message: str, retry_after: int | None = None) -> None:
        super().__init__(message)
        self.retry_after = retry_after


@dataclass(frozen=True)
class DailyForecast:
    """One day at one place, in the place's local time zone. Missing values are None."""

    date: date
    weather_code: int | None  # WMO code
    temp_max: float | None  # deg C
    temp_min: float | None
    precipitation_mm: float | None
    precipitation_probability: int | None  # percent
    wind_gusts_kmh: float | None


class WeatherSource(Protocol):
    async def forecast(self, point: LonLat, start: date, end: date) -> list[DailyForecast]:
        """Daily forecast for a (longitude, latitude) point from `start` to `end` inclusive."""
        ...
