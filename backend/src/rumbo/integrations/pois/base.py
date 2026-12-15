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
    HOTEL = "hotel"  # tourism=hotel and tourism=motel
    GUEST_HOUSE = "guest_house"
    # City sights; unnamed features are dropped by the Overpass adapter.
    SIGHT = "sight"
    MUSEUM = "museum"
    FOOD = "food"
    CAFE = "cafe"
    BAR = "bar"
    PARK = "park"
    # Indoor set (rainy-day ideas), only returned by `search_indoor`; MUSEUM is shared. The
    # Overpass adapter assigns these with its own classifier, so Explore categories
    # (aquarium stays SIGHT there) keep their values.
    AQUARIUM = "aquarium"
    INDOOR_POOL = "indoor_pool"
    THERMAL_BATH = "thermal_bath"
    CINEMA = "cinema"
    CLIMBING_HALL = "climbing_hall"
    MALL = "mall"
    COVERED_MARKET = "covered_market"
    LIBRARY = "library"


# The indoor set in display order (see `PoiSource.search_indoor`).
INDOOR_CATEGORIES: tuple[PoiCategory, ...] = (
    PoiCategory.MUSEUM,
    PoiCategory.AQUARIUM,
    PoiCategory.INDOOR_POOL,
    PoiCategory.THERMAL_BATH,
    PoiCategory.CINEMA,
    PoiCategory.CLIMBING_HALL,
    PoiCategory.MALL,
    PoiCategory.COVERED_MARKET,
    PoiCategory.LIBRARY,
)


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

    async def search_indoor(
        self,
        point: LonLat,
        radius_m: int,
        limit: int | None = None,
    ) -> list[PoiResult]:
        """Named indoor places (`INDOOR_CATEGORIES`) within `radius_m` of a point, from one
        provider request."""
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


@dataclass(frozen=True)
class EmissionZoneRing:
    """One member line of a zone boundary. Not necessarily closed: members of a relation
    are joined into polygons later (in PostGIS)."""

    role: str  # "outer" | "inner"
    points: list[LonLat]


@dataclass(frozen=True)
class EmissionZoneResult:
    osm_ref: str  # "relation/123", "way/456"
    kind: str  # the boundary tag: "low_emission_zone" | "limited_traffic"
    name: str | None  # capped at 200 chars
    website: str | None  # http(s) only, at most 500 chars
    tags_country: str | None  # ISO alpha-2 from the OSM tags, if present
    rings: list[EmissionZoneRing]


class EmissionZoneSource(Protocol):
    async def search_emission_zones(self, bbox: BBox) -> list[EmissionZoneResult]:
        """Low-emission zones (boundary geometry) inside a (min_lon, min_lat, max_lon,
        max_lat) box."""
        ...
