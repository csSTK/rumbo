import math
from dataclasses import dataclass
from typing import Literal, Protocol

from rumbo.common.text import clean_text


class GeocodingError(Exception):
    """Geocoding failed. The message never contains the provider key or URL."""


class GeocodingNotConfiguredError(GeocodingError):
    """No provider key is configured."""


class GeocodingDailyLimitError(GeocodingError):
    """The operator's daily cap on geocoding requests for the whole instance is reached."""


# (min_lon, min_lat, max_lon, max_lat). A box that crosses the antimeridian (Fiji, Chukotka) has
# min_lon > max_lon and spans east from min_lon over +-180 to max_lon.
BBox = tuple[float, float, float, float]

# Restricts a search to a kind of place; `settlement` = cities, towns, villages and districts.
SearchScope = Literal["settlement"]

# A crossing box wider than this is treated as an inverted box, not as a real area.
MAX_CROSSING_WIDTH_DEG = 180


def valid_bbox(value: object, *, allow_crossing: bool = False) -> BBox | None:
    """Return the box as four floats, or None when it is not a usable [min_lon, min_lat, max_lon,
    max_lat] (wrong shape, non-finite, out of range, or min >= max). Provider data is untrusted.
    With `allow_crossing` a box with min_lon > max_lon is kept as an antimeridian-crossing box if
    its wrapped width is at most 180 degrees; callers that cannot handle those (query parameters,
    Overpass) leave it off."""
    if not isinstance(value, (list, tuple)) or len(value) != 4:
        return None
    try:
        min_lon, min_lat, max_lon, max_lat = (float(v) for v in value)
    except TypeError, ValueError:
        return None
    if not all(math.isfinite(v) for v in (min_lon, min_lat, max_lon, max_lat)):
        return None
    if not (-180 <= min_lon <= 180 and -180 <= max_lon <= 180 and -90 <= min_lat < max_lat <= 90):
        return None
    if min_lon > max_lon:
        if not allow_crossing or max_lon + 360 - min_lon > MAX_CROSSING_WIDTH_DEG:
            return None
    elif min_lon == max_lon:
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
    # Provider relevance/importance, higher is better; None when the provider gives none.
    importance: float | None = None
    # A city, town, village or district (as opposed to a POI, address or road).
    settlement: bool = False

    def __post_init__(self) -> None:
        # Provider names are untrusted: bidi and invisible characters go here, so every consumer
        # (storage, dedupe, display) sees one cleaned name. A name empty afterwards is dropped by
        # the parsers, like any nameless result.
        object.__setattr__(self, "name", clean_text(self.name))
        for field_name in ("address", "category"):  # empty after cleaning means none
            value = getattr(self, field_name)
            if isinstance(value, str):
                object.__setattr__(self, field_name, clean_text(value) or None)


class Geocoder(Protocol):
    async def search(
        self,
        query: str,
        near: tuple[float, float] | None = None,
        bbox: BBox | None = None,
        scope: SearchScope | None = None,
        lang: str | None = None,
    ) -> list[GeocodedPlace]:
        """Search places; `near` is a (longitude, latitude) bias, `bbox` a box the provider
        favours (e.g. the city the user is planning in), `scope` restricts the kind of result,
        `lang` is the two-letter language of the returned names (None = provider default)."""
        ...
