from dataclasses import dataclass
from typing import Protocol


class GeocodingError(Exception):
    """Geocoding failed. The message never contains the provider key or URL."""


class GeocodingNotConfiguredError(GeocodingError):
    """No provider key is configured."""


@dataclass(frozen=True)
class GeocodedPlace:
    name: str
    longitude: float
    latitude: float
    address: str | None
    country_code: str
    timezone: str
    category: str | None
    external_ref: str
    opening_hours: str | None = None


class Geocoder(Protocol):
    async def search(
        self, query: str, near: tuple[float, float] | None = None
    ) -> list[GeocodedPlace]:
        """Search places; `near` is a (longitude, latitude) bias."""
        ...
