import logging
import math
from dataclasses import dataclass
from typing import Annotated, Any

import httpx
from fastapi import Depends

from rumbo.config import Settings, get_settings
from rumbo.integrations.country import normalize_country
from rumbo.integrations.daily_cap import DAILY_RETRY_AFTER, DailyCap, shared_cap
from rumbo.integrations.geocoding.base import valid_bbox
from rumbo.integrations.geocoding.photon import ACCOMMODATION_TYPES
from rumbo.integrations.pois.base import (
    BBox,
    LonLat,
    PoiCategory,
    PoiDailyLimitError,
    PoiError,
    PoiRateLimitedError,
    PoiResult,
    PoiResults,
    PoiTimeoutError,
)
from rumbo.integrations.pois.services import parse_services

logger = logging.getLogger(__name__)

USER_AGENT = "Rumbo/0.1 (self-hosted trip planner; POI search)"
DEFAULT_LIMIT = 100
MAX_LIMIT = 200
MAX_CORRIDOR_POINTS = 80
MAX_RADIUS_M = 50_000

# Overpass selectors per category (nodes and ways via `nw`; relations are not used).
# A category may need several selectors (Overpass cannot OR different keys in one filter).
_SELECTORS: dict[PoiCategory, tuple[str, ...]] = {
    PoiCategory.CAMPSITE: ('["tourism"="camp_site"]',),
    PoiCategory.OVERNIGHT_PARKING: ('["tourism"="caravan_site"]',),
    PoiCategory.DUMP_STATION: (
        '["amenity"="sanitary_dump_station"]',
        '["amenity"="water_point"]',
        '["amenity"="drinking_water"]["caravans"="yes"]',
        '["amenity"="drinking_water"]["motorhome"="yes"]',
    ),
    PoiCategory.FUEL: ('["amenity"="fuel"]',),
    PoiCategory.CHARGING: ('["amenity"="charging_station"]',),
    PoiCategory.HOSTEL: ('["tourism"="hostel"]',),
    PoiCategory.GUEST_HOUSE: ('["tourism"="guest_house"]',),
    PoiCategory.SIGHT: (
        '["tourism"~"^(attraction|viewpoint)$"]',
        '["historic"~"^(monument|memorial|castle|ruins|archaeological_site)$"]',
        '["tourism"~"^(zoo|aquarium|theme_park)$"]',
    ),
    PoiCategory.MUSEUM: ('["tourism"~"^(museum|gallery)$"]',),
    PoiCategory.FOOD: ('["amenity"~"^(restaurant|fast_food)$"]',),
    PoiCategory.CAFE: ('["amenity"="cafe"]',),
    PoiCategory.BAR: ('["amenity"~"^(bar|pub)$"]',),
    PoiCategory.PARK: ('["leisure"~"^(park|garden)$"]',),
}
# City categories are only useful with a name; the others get a generic fallback name.
_NAME_REQUIRED = frozenset(
    {
        PoiCategory.SIGHT,
        PoiCategory.MUSEUM,
        PoiCategory.FOOD,
        PoiCategory.CAFE,
        PoiCategory.BAR,
        PoiCategory.PARK,
    }
)
_DETAIL_PREFIXES = ("socket:",)
_DETAIL_KEYS = ("capacity",)


MAX_NAME_LENGTH = 100
_REGEX_SPECIAL = frozenset("\\.^$|?*+()[]{}")


@dataclass(frozen=True)
class LodgingResult:
    osm_id: str  # "node/123", "way/456"
    name: str
    longitude: float
    latitude: float
    tourism: str  # one of ACCOMMODATION_TYPES
    country_code: str | None = None


class OverpassClient:
    """Overpass API (OpenStreetMap) POI source. Public data, no key."""

    def __init__(
        self,
        url: str,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        timeout: float = 30,
        query_timeout: int = 25,
        daily_cap: DailyCap | None = None,
    ) -> None:
        self._daily_cap = daily_cap or DailyCap(2**31)
        self._url = url
        self._transport = transport
        self._timeout = timeout
        self._query_timeout = query_timeout

    async def search_around(
        self,
        point: LonLat,
        radius_m: int,
        categories: list[PoiCategory],
        limit: int | None = None,
    ) -> PoiResults:
        radius = _radius(radius_m)
        lon, lat = _coord(point)
        return await self._run(f"around:{radius},{lat},{lon}", categories, limit)

    async def search_bbox(
        self,
        bbox: BBox,
        categories: list[PoiCategory],
        limit: int | None = None,
    ) -> PoiResults:
        min_lon, min_lat, max_lon, max_lat = _bbox(bbox)
        # Overpass order is (south, west, north, east).
        return await self._run(f"{min_lat},{min_lon},{max_lat},{max_lon}", categories, limit)

    async def search_along(
        self,
        line: list[LonLat],
        radius_m: int,
        categories: list[PoiCategory],
        limit: int | None = None,
    ) -> PoiResults:
        if len(line) < 2:
            raise ValueError("A corridor needs at least two points")
        radius = _radius(radius_m)
        points = [_coord(p) for p in line]
        coords = ",".join(f"{lat},{lon}" for lon, lat in _sample(points, MAX_CORRIDOR_POINTS))
        return await self._run(f"around:{radius},{coords}", categories, limit)

    async def search_lodging_by_name(
        self,
        name: str,
        point: LonLat,
        radius_m: int,
        limit: int | None = None,
    ) -> list[LodgingResult]:
        """Lodging (`ACCOMMODATION_TYPES`) whose name contains `name` (case-insensitive,
        literal: regex metacharacters are escaped) within `radius_m` of a point."""
        pattern = _name_pattern(name)
        radius = _radius(radius_m)
        lon, lat = _coord(point)
        cap = max(1, min(limit or DEFAULT_LIMIT, MAX_LIMIT))
        types = "|".join(ACCOMMODATION_TYPES)
        query = (
            f"[out:json][timeout:{self._query_timeout}];"
            f'nw["tourism"~"^({types})$"]["name"~"{pattern}",i](around:{radius},{lat},{lon});'
            f"out center {cap};"
        )
        elements = await self._fetch(query)
        parsed = (_parse_lodging(e) for e in elements)
        return [r for r in parsed if r is not None][:cap]

    async def _run(self, area: str, categories: list[PoiCategory], limit: int | None) -> PoiResults:
        if not categories:
            return PoiResults()
        cap = max(1, min(limit or DEFAULT_LIMIT, MAX_LIMIT))
        parts = "".join(
            f"nw{selector}({area});"
            for c in dict.fromkeys(categories)
            for selector in _SELECTORS[c]
        )
        query = f"[out:json][timeout:{self._query_timeout}];({parts});out center {cap};"
        elements = await self._fetch(query)
        parsed = (_parse_element(e) for e in elements)
        out = PoiResults(r for r in parsed if r is not None)
        del out[cap:]
        # Judged on the raw count: malformed elements dropped above must not hide a hit cap.
        out.truncated = len(elements) >= cap
        return out

    async def _fetch(self, query: str) -> list[Any]:
        """POST one Overpass query; the raw elements, or a mapped `PoiError`."""
        if not self._daily_cap.take():
            raise PoiDailyLimitError("POI daily limit reached", DAILY_RETRY_AFTER)
        try:
            async with httpx.AsyncClient(
                transport=self._transport, timeout=self._timeout, headers={"User-Agent": USER_AGENT}
            ) as client:
                response = await client.post(self._url, data={"data": query})
        except httpx.TimeoutException:
            raise PoiTimeoutError("POI provider timed out") from None
        except httpx.HTTPError as exc:
            logger.warning("Overpass request failed: %s", type(exc).__name__)
            raise PoiError("POI provider unavailable") from None
        if response.status_code == httpx.codes.TOO_MANY_REQUESTS:
            raise PoiRateLimitedError("POI provider rate limit reached", _retry_after(response))
        if response.status_code == httpx.codes.GATEWAY_TIMEOUT:
            raise PoiTimeoutError("POI provider timed out")
        if response.status_code != httpx.codes.OK:
            logger.warning("Overpass returned status %s", response.status_code)
            raise PoiError("POI provider unavailable")
        try:
            body = response.json()
            elements = body["elements"]
            if not isinstance(elements, list):
                raise TypeError
            remark = str(body.get("remark") or "")
        except ValueError, KeyError, TypeError, AttributeError:
            raise PoiError("POI provider returned an invalid response") from None
        if "runtime error" in remark.lower() or "timed out" in remark.lower():
            # HTTP 200 with partial elements: never hand truncated results to callers.
            logger.warning("Overpass runtime remark: %s", remark[:200])
            if "timed out" in remark.lower():
                raise PoiTimeoutError("POI provider timed out")
            raise PoiError("POI provider failed to answer the query")
        return elements


def _retry_after(response: httpx.Response) -> int | None:
    value = response.headers.get("Retry-After", "")
    # Length guard: int() raises past ~4300 digits, and 9 digits is far beyond any real Retry-After.
    if not (value.isascii() and value.isdigit() and len(value) <= 9):
        return None
    return int(value)


def _radius(radius_m: int) -> int:
    radius = int(radius_m)  # ValueError for junk such as "1000);out;("
    if not 1 <= radius <= MAX_RADIUS_M:
        raise ValueError(f"radius must be between 1 and {MAX_RADIUS_M} metres")
    return radius


def _name_pattern(name: str) -> str:
    """A user name as a literal Overpass regex, safe inside a double-quoted QL string."""
    text = " ".join(name.split())[:MAX_NAME_LENGTH]
    if not text or any(ord(ch) < 32 for ch in text):
        raise ValueError("name must not be empty")
    # 1. regex-escape (a literal backslash becomes two); 2. escape for the QL string
    # (every backslash doubled, quotes escaped), so a literal backslash is sent as four.
    regex = "".join("\\" + ch if ch in _REGEX_SPECIAL else ch for ch in text)
    return regex.replace("\\", "\\\\").replace('"', '\\"')


def _parse_lodging(element: Any) -> LodgingResult | None:
    """Untrusted provider data: anything malformed or incomplete is dropped."""
    try:
        kind, osm_id = element["type"], int(element["id"])
        tags = element["tags"]
        if kind not in ("node", "way") or not isinstance(tags, dict):
            return None
        tourism = tags.get("tourism")
        name = str(tags.get("name") or "").strip()
        if tourism not in ACCOMMODATION_TYPES or not name:
            return None
        pos = element if kind == "node" else element["center"]
        lat, lon = float(pos["lat"]), float(pos["lon"])
        if not (-180 <= lon <= 180 and -90 <= lat <= 90):
            return None
        return LodgingResult(
            osm_id=f"{kind}/{osm_id}",
            name=name[:300],
            longitude=lon,
            latitude=lat,
            tourism=tourism,
            country_code=normalize_country(tags.get("addr:country")),
        )
    except KeyError, TypeError, ValueError, AttributeError:
        return None


def _bbox(bbox: BBox) -> BBox:
    box = valid_bbox(bbox)
    if box is None:
        raise ValueError("invalid bounding box")
    return box


def _coord(point: LonLat) -> LonLat:
    lon, lat = float(point[0]), float(point[1])
    if not (math.isfinite(lon) and math.isfinite(lat) and -180 <= lon <= 180 and -90 <= lat <= 90):
        raise ValueError("invalid coordinate")
    return lon, lat


def _sample(line: list[LonLat], max_points: int) -> list[LonLat]:
    """Evenly spaced points, always keeping the first and last."""
    n = len(line)
    if n <= max_points:
        return list(line)
    idx = sorted({round(i * (n - 1) / (max_points - 1)) for i in range(max_points)})
    return [line[i] for i in idx]


def _category(tags: dict[str, Any]) -> PoiCategory | None:
    tourism, amenity = tags.get("tourism"), tags.get("amenity")
    historic, leisure = tags.get("historic"), tags.get("leisure")
    if tourism == "camp_site":
        return PoiCategory.CAMPSITE
    if tourism == "caravan_site":
        return PoiCategory.OVERNIGHT_PARKING
    if amenity in ("sanitary_dump_station", "water_point") or (
        amenity == "drinking_water" and "yes" in (tags.get("caravans"), tags.get("motorhome"))
    ):
        return PoiCategory.DUMP_STATION
    if tourism == "hostel":
        return PoiCategory.HOSTEL
    if tourism == "guest_house":
        return PoiCategory.GUEST_HOUSE
    if amenity == "fuel":
        return PoiCategory.FUEL
    if amenity == "charging_station":
        return PoiCategory.CHARGING
    if tourism in ("museum", "gallery"):
        return PoiCategory.MUSEUM
    if tourism in ("attraction", "viewpoint", "zoo", "aquarium", "theme_park") or historic in (
        "monument",
        "memorial",
        "castle",
        "ruins",
        "archaeological_site",
    ):
        return PoiCategory.SIGHT
    if amenity in ("restaurant", "fast_food"):
        return PoiCategory.FOOD
    if amenity == "cafe":
        return PoiCategory.CAFE
    if amenity in ("bar", "pub"):
        return PoiCategory.BAR
    if leisure in ("park", "garden"):
        return PoiCategory.PARK
    return None


def _parse_element(element: Any) -> PoiResult | None:
    """Untrusted provider data: anything malformed or incomplete is dropped."""
    try:
        kind, osm_id = element["type"], int(element["id"])
        if kind not in ("node", "way"):
            return None
        tags = element["tags"]
        if not isinstance(tags, dict):
            return None
        category = _category(tags)
        if category is None:
            return None
        pos = element if kind == "node" else element["center"]
        lat, lon = float(pos["lat"]), float(pos["lon"])
        if not (-180 <= lon <= 180 and -90 <= lat <= 90):
            return None
        name = next(
            (str(tags[k]).strip() for k in ("name", "brand", "operator") if tags.get(k)), ""
        )
        if not name and category in _NAME_REQUIRED:
            return None
        hours = tags.get("opening_hours")
        details = {
            str(k)[:50]: str(v)[:100]
            for k, v in tags.items()
            if k in _DETAIL_KEYS or str(k).startswith(_DETAIL_PREFIXES)
        }
        return PoiResult(
            osm_id=f"{kind}/{osm_id}",
            name=name[:300] or None,
            longitude=lon,
            latitude=lat,
            category=category,
            opening_hours=str(hours)[:300] if hours else None,
            country_code=normalize_country(tags.get("addr:country")),
            details=details,
            services=parse_services(tags, category),
        )
    except KeyError, TypeError, ValueError, AttributeError:
        return None


def get_poi_source(settings: Annotated[Settings, Depends(get_settings)]) -> OverpassClient:
    """FastAPI dependency (override in tests)."""
    return OverpassClient(
        settings.overpass_url,
        timeout=settings.overpass_timeout,
        query_timeout=settings.overpass_query_timeout,
        daily_cap=shared_cap("overpass", settings.poi_daily_limit),
    )
