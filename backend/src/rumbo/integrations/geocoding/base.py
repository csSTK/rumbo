import math
from dataclasses import dataclass
from typing import Protocol


class GeocodingError(Exception):
    """Geocoding failed. The message never contains the provider key or URL."""


class GeocodingNotConfiguredError(GeocodingError):
    """No provider key is configured."""


BBox = tuple[float, float, float, float]  # (min_lon, min_lat, max_lon, max_lat)


def valid_bbox(value: object) -> BBox | None:
    """Return the box as four floats, or None when it is not a usable [min_lon, min_lat, max_lon,
    max_lat] (wrong shape, non-finite, out of range, or min >= max). Provider data is untrusted."""
    if not isinstance(value, (list, tuple)) or len(value) != 4:
        return None
    try:
        min_lon, min_lat, max_lon, max_lat = (float(v) for v in value)
    except (TypeError, ValueError):
        return None
    if not all(math.isfinite(v) for v in (min_lon, min_lat, max_lon, max_lat)):
        return None
    if not (-180 <= min_lon < max_lon <= 180 and -90 <= min_lat < max_lat <= 90):
        return None
    return (min_lon, min_lat, max_lon, max_lat)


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
    bbox: BBox | None = None


class Geocoder(Protocol):
    async def search(
        self,
        query: str,
        near: tuple[float, float] | None = None,
        bbox: BBox | None = None,
    ) -> list[GeocodedPlace]:
        """Search places; `near` is a (longitude, latitude) bias, `bbox` a box the provider
        favours (e.g. the city the user is planning in)."""
        ...
