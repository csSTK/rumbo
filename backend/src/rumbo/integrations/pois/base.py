from dataclasses import dataclass, field
from enum import StrEnum
from typing import Protocol

LonLat = tuple[float, float]
BBox = tuple[float, float, float, float]  # (min_lon, min_lat, max_lon, max_lat)


class PoiCategory(StrEnum):
    CAMPSITE = "campsite"
    OVERNIGHT_PARKING = "overnight_parking"  # tourism=caravan_site
    DUMP_STATION = "dump_station"  # sanitary dump stations and water points for campers
    FUEL = "fuel"
    CHARGING = "charging"
    HOSTEL = "hostel"
    GUEST_HOUSE = "guest_house"
    # City sights; unnamed features are dropped by the Overpass adapter.
    SIGHT = "sight"
    MUSEUM = "museum"
    FOOD = "food"
    CAFE = "cafe"
    BAR = "bar"
    PARK = "park"


class PoiError(Exception):
    """POI lookup failed. Messages are safe to show; they never contain internals."""


class PoiTimeoutError(PoiError):
    """The provider or the connection timed out."""


class PoiRateLimitedError(PoiError):
    def __init__(self, message: str, retry_after: int | None = None) -> None:
        super().__init__(message)
        self.retry_after = retry_after


class PoiDailyLimitError(PoiRateLimitedError):
    """The operator's daily cap on POI requests for the whole instance is reached."""


@dataclass(frozen=True)
class PoiServices:
    """Camper services parsed from OSM tags. None = unknown (never guessed as False)."""

    water: bool | None = None
    dump_grey: bool | None = None
    dump_black: bool | None = None
    power: bool | None = None
    toilets: bool | None = None
    showers: bool | None = None
    fee: bool | None = None
    max_stay: str | None = None  # free text, capped at 50 chars
    website: str | None = None  # http(s) URL only


@dataclass(frozen=True)
class PoiResult:
    osm_id: str  # "node/123", "way/456"
    name: str | None
    longitude: float
    latitude: float
    category: PoiCategory
    opening_hours: str | None = None
    country_code: str | None = None  # ISO alpha-2 from the OSM addr:country tag, if present
    # Selected raw OSM tags (charging: capacity, socket:*).
    details: dict[str, str] = field(default_factory=dict)
    # Set for campsite, overnight_parking and dump_station; None for other categories.
    services: PoiServices | None = None


class PoiResults(list[PoiResult]):
    """Search answer. `truncated`: the provider hit its result cap, so more may exist."""

    truncated: bool = False


class PoiSource(Protocol):
    async def search_around(
        self,
        point: LonLat,
        radius_m: int,
        categories: list[PoiCategory],
        limit: int | None = None,
    ) -> list[PoiResult]:
        """POIs within `radius_m` of a (longitude, latitude) point."""
        ...

    async def search_bbox(
        self,
        bbox: BBox,
        categories: list[PoiCategory],
        limit: int | None = None,
    ) -> list[PoiResult]:
        """POIs inside a (min_lon, min_lat, max_lon, max_lat) box."""
        ...

    async def search_along(
        self,
        line: list[LonLat],
        radius_m: int,
        categories: list[PoiCategory],
        limit: int | None = None,
    ) -> list[PoiResult]:
        """POIs within `radius_m` of a (longitude, latitude) polyline."""
        ...
