import math
import uuid
from datetime import date
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from rumbo.integrations.geocoding.base import valid_bbox
from rumbo.pois.emission_stickers import StickerRequirement
from rumbo.pois.tolls import TollType


class PlaceOut(BaseModel):
    """A cached place as the client sees it (no provider reference or keys)."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    name: str
    longitude: float
    latitude: float
    address: str | None
    country_code: str
    timezone: str
    category: str | None
    # [min_lon, min_lat, max_lon, max_lat] of an area place (city), else null.
    bbox: tuple[float, float, float, float] | None = None


class AccommodationOut(PlaceOut):
    """A lodging or address match; `kind` is the OSM tourism value (hotel, hostel, guest_house,
    camp_site, ...) or `address`."""

    kind: str


Query = Annotated[str, Field(min_length=1, max_length=200)]


def parse_near(value: str) -> tuple[float, float]:
    """Parse `lon,lat`; raises ValueError when malformed or out of range."""
    parts = value.split(",")
    if len(parts) != 2:
        raise ValueError("near must be 'longitude,latitude'")
    lon, lat = float(parts[0]), float(parts[1])
    if not (math.isfinite(lon) and math.isfinite(lat) and -180 <= lon <= 180 and -90 <= lat <= 90):
        raise ValueError("near is out of range")
    return lon, lat


def parse_bbox(value: str) -> tuple[float, float, float, float]:
    """Parse `min_lon,min_lat,max_lon,max_lat`; raises ValueError when malformed or not a valid
    box. Client input is untrusted."""
    box = valid_bbox(value.split(","))
    if box is None:
        raise ValueError("bbox must be 'min_lon,min_lat,max_lon,max_lat'")
    return box


class PoiServicesOut(BaseModel):
    """Camper services from OSM tags; null = unknown (tag missing or unclear), never false."""

    water: bool | None = None
    dump_grey: bool | None = None
    dump_black: bool | None = None
    power: bool | None = None
    toilets: bool | None = None
    showers: bool | None = None
    fee: bool | None = None
    max_stay: str | None = None
    website: str | None = None


class PoiOut(PlaceOut):
    """A place found by a POI search."""

    opening_hours: str | None
    # Selected raw OSM tags (charging: capacity, socket:*).
    details: dict[str, str]
    # Camper services for campsite, overnight_parking and dump_station; null for other categories.
    services: PoiServicesOut | None = None


class ChargerOut(PoiOut):
    """A charging station offered for a target point."""

    distance_from_route_m: int


class ChargingTargetOut(BaseModel):
    """Where along the leg to charge (80% of the range, then again) and the chargers near it."""

    distance_km: float
    longitude: float
    latitude: float
    chargers: list[ChargerOut]


class ChargingSuggestionsOut(BaseModel):
    ev_range_km: int
    targets: list[ChargingTargetOut]


class TollCountryOut(BaseModel):
    """Toll rule for one European country; country names are localized by the client."""

    country_code: str  # ISO 3166-1 alpha-2
    toll_type: TollType
    info_url: str | None  # official page; None when no passenger-car toll
    foreign_only: bool  # applies only to vehicles not registered in the country (e.g. MD, BY)


class HintAnchorOut(BaseModel):
    """The place the day's hints are about (overnight stop, else last stop)."""

    name: str
    longitude: float
    latitude: float


class HintLinkOut(BaseModel):
    """A static deep link to a third-party search page; nothing is booked or scraped."""

    kind: Literal["accommodation", "transport"]
    provider: Literal["hostelworld", "rome2rio", "flixbus"]
    label: str
    url: str


class HintsOut(BaseModel):
    anchor: HintAnchorOut | None
    options: list[PoiOut]
    links: list[HintLinkOut]


class AiHintOut(BaseModel):
    """One AI-written budget tip. `url` is None unless it points at an allowlisted host."""

    text: str
    kind: Literal["accommodation", "transport", "general"]
    url: str | None = None


class AiHintsOut(BaseModel):
    ai: bool
    fallback_reason: Literal["no_key", "limit", "error"] | None = None
    hints: list[AiHintOut]


class StickerOut(BaseModel):
    """Low-emission sticker or registration for one country; names are localized by the client."""

    country_code: str  # ISO 3166-1 alpha-2
    sticker: str  # stable key, the client maps it to a localized name
    requirement: StickerRequirement
    info_url: str  # official https page
    as_of: date  # when the entry was last checked against the linked page


class IndoorIdeaOut(BaseModel):
    """One rainy-day idea: a stored place (so the client can add it as a stop), its indoor
    category (or `cafe`), the distance from the anchor and whether it is open on the day."""

    place: PlaceOut
    category: str
    distance_m: int
    open_today: Literal["open", "unknown"]
    opening_hours: str | None


class IndoorIdeasOut(BaseModel):
    """Indoor ideas around a day's anchor (lodging, else stay, else last stop); `anchor` is null
    and `ideas` empty when the day has none of them."""

    anchor: HintAnchorOut | None
    radius_m: int
    ideas: list[IndoorIdeaOut]


class HoursFillOut(BaseModel):
    filled: int  # places that got opening hours
