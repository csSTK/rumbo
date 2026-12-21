import logging
import math
import re
from collections.abc import Callable
from dataclasses import dataclass
from typing import Annotated, Any

import httpx
from fastapi import Depends

from rumbo.common.geo import EARTH_RADIUS_M
from rumbo.common.text import clean_text
from rumbo.config import Settings, get_settings
from rumbo.integrations.country import normalize_country
from rumbo.integrations.daily_cap import DAILY_RETRY_AFTER, DailyCap, shared_cap
from rumbo.integrations.geocoding.base import valid_bbox
from rumbo.integrations.geocoding.photon import ACCOMMODATION_TYPES
from rumbo.integrations.pois.base import (
    BBox,
    EmissionZoneResult,
    EmissionZoneRing,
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
    PoiCategory.HOTEL: ('["tourism"~"^(hotel|motel)$"]',),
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
# Indoor set for `search_indoor` (OSM wiki tags). One category per element, assigned by
# `_indoor_category`; the selectors below must stay in sync with it.
#   museum:         tourism=museum | gallery
#   aquarium:       tourism=aquarium
#   indoor pool:    leisure=swimming_pool + indoor=yes|covered=yes; leisure=sports_centre|
#                   water_park + sport=swimming + indoor=yes|covered=yes (outdoor pools dropped)
#   thermal bath:   amenity=public_bath + bath:type=thermal
#   cinema:         amenity=cinema
#   climbing hall:  leisure=sports_centre + sport=climbing (also in a `;` list)
#   mall:           shop=mall
#   covered market: amenity=marketplace + covered=yes|indoor=yes or a building=* (not "no")
#   library:        amenity=library
_INDOOR_SELECTORS: tuple[str, ...] = (
    '["tourism"~"^(museum|gallery)$"]',
    '["tourism"="aquarium"]',
    '["leisure"="swimming_pool"]["indoor"="yes"]',
    '["leisure"="swimming_pool"]["covered"="yes"]',
    '["leisure"~"^(sports_centre|water_park)$"]["sport"~"swimming"]["indoor"="yes"]',
    '["leisure"~"^(sports_centre|water_park)$"]["sport"~"swimming"]["covered"="yes"]',
    '["amenity"="public_bath"]["bath:type"="thermal"]',
    '["amenity"="cinema"]',
    '["leisure"="sports_centre"]["sport"~"climbing"]',
    '["shop"="mall"]',
    '["amenity"="marketplace"]["covered"="yes"]',
    '["amenity"="marketplace"]["indoor"="yes"]',
    '["amenity"="marketplace"]["building"]',
    '["amenity"="library"]',
)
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
MAX_EMISSION_ZONES = 200
MAX_ZONE_NAME_LENGTH = 200
MAX_ZONE_WEBSITE_LENGTH = 500
MAX_ZONE_MEMBERS = 500
MAX_ZONE_POINTS = 20_000  # per ring, and in total per zone
MAX_ZONE_BBOX_DEG = 2.0  # callers query small cells; bounds the `out geom` answer
_REGEX_SPECIAL = frozenset("\\.^$|?*+()[]{}")


@dataclass(frozen=True)
class LodgingResult:
    osm_id: str  # "node/123", "way/456"
    name: str
    longitude: float
    latitude: float
    tourism: str  # one of ACCOMMODATION_TYPES
    country_code: str | None = None


MAX_HOURS_IDS = 50
_OSM_ID = re.compile(r"(node|way|relation)/([1-9][0-9]{0,17})")
_HOURS_MAX_LENGTH = 300


@dataclass(frozen=True)
class HoursCandidate:
    osm_id: str  # "node/123", "way/456", "relation/789"
    name: str
    opening_hours: str | None
    distance_m: float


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

    async def search_indoor(
        self,
        point: LonLat,
        radius_m: int,
        limit: int | None = None,
    ) -> PoiResults:
        """Named indoor places (`INDOOR_CATEGORIES`) around a point: one Overpass request
        for the whole set; each element gets exactly one indoor category."""
        radius = _radius(radius_m)
        lon, lat = _coord(point)
        area = f"around:{radius},{lat},{lon}"
        parts = "".join(f"nw{selector}({area});" for selector in _INDOOR_SELECTORS)
        return await self._query_pois(parts, limit, _parse_indoor_element)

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

    async def hours_by_ids(self, osm_ids: list[str]) -> dict[str, str | None]:
        """`opening_hours` of up to `MAX_HOURS_IDS` OSM objects ("node/1", "way/2",
        "relation/3") in one union query. Objects the provider did not return are absent
        from the result; returned objects without the tag map to None. Ids that do not
        match the format (or too many) raise ValueError before any request."""
        if len(osm_ids) > MAX_HOURS_IDS:
            raise ValueError(f"at most {MAX_HOURS_IDS} ids")
        by_kind: dict[str, list[str]] = {"node": [], "way": [], "relation": []}
        for raw in dict.fromkeys(osm_ids):
            match = _OSM_ID.fullmatch(raw) if isinstance(raw, str) else None
            if match is None:
                raise ValueError("invalid OSM id")
            by_kind[match.group(1)].append(match.group(2))
        parts = "".join(
            f"{'rel' if kind == 'relation' else kind}(id:{','.join(ids)});"
            for kind, ids in by_kind.items()
            if ids
        )
        if not parts:
            return {}
        query = f"[out:json][timeout:{self._query_timeout}];({parts});out tags;"
        out: dict[str, str | None] = {}
        for element in await self._fetch(query):
            try:
                kind, osm_id = element["type"], str(int(element["id"]))
                tags = element["tags"]
                if kind not in by_kind or osm_id not in by_kind[kind]:
                    continue
                if not isinstance(tags, dict):
                    continue
            except KeyError, TypeError, ValueError, AttributeError:
                continue
            out[f"{kind}/{osm_id}"] = _hours(tags)
        return out

    async def hours_near(
        self, name: str, lon: float, lat: float, radius_m: int = 50
    ) -> list[HoursCandidate]:
        """Named OSM objects whose name contains `name` (case-insensitive, literal)
        within `radius_m` of a point, nearest first, with their `opening_hours`."""
        pattern = _name_pattern(name)
        radius = _radius(radius_m)
        lon, lat = _coord((lon, lat))
        query = (
            f"[out:json][timeout:{self._query_timeout}];"
            f'nwr["name"~"{pattern}",i](around:{radius},{lat},{lon});out center {DEFAULT_LIMIT};'
        )
        parsed = (_parse_candidate(e, lon, lat) for e in await self._fetch(query))
        return sorted((c for c in parsed if c is not None), key=lambda c: c.distance_m)

    async def search_emission_zones(self, bbox: BBox) -> list[EmissionZoneResult]:
        """Low-emission zone boundaries (relations and ways) inside a box, with full
        geometry (`out geom`). Rings are raw member lines; no polygon assembly here.

        The box must be at most `MAX_ZONE_BBOX_DEG` degrees wide and tall (ValueError
        otherwise, no request): geometry answers are large."""
        min_lon, min_lat, max_lon, max_lat = _bbox(bbox)
        if max_lon - min_lon > MAX_ZONE_BBOX_DEG or max_lat - min_lat > MAX_ZONE_BBOX_DEG:
            raise ValueError("bounding box too large for emission zones")
        area = f"{min_lat},{min_lon},{max_lat},{max_lon}"
        parts = "".join(
            f'{el}["boundary"="{boundary}"]({area});'
            for boundary in ("low_emission_zone", "limited_traffic")
            for el in ("relation", "way")
        )
        query = f"[out:json][timeout:{self._query_timeout}];({parts});out geom;"
        elements = await self._fetch(query)
        zones: list[EmissionZoneResult] = []
        for element in elements:
            zone = _parse_emission_zone(element)
            if zone is not None:
                zones.append(zone)
                if len(zones) >= MAX_EMISSION_ZONES:
                    break
        return zones

    async def _run(self, area: str, categories: list[PoiCategory], limit: int | None) -> PoiResults:
        if not categories:
            return PoiResults()
        # Indoor-only categories have no Explore selectors: they are ignored here.
        parts = "".join(
            f"nw{selector}({area});"
            for c in dict.fromkeys(categories)
            for selector in _SELECTORS.get(c, ())
        )
        if not parts:
            return PoiResults()
        return await self._query_pois(parts, limit, _parse_element)

    async def _query_pois(
        self, parts: str, limit: int | None, parse: Callable[[Any], PoiResult | None]
    ) -> PoiResults:
        cap = max(1, min(limit or DEFAULT_LIMIT, MAX_LIMIT))
        query = f"[out:json][timeout:{self._query_timeout}];({parts});out center {cap};"
        elements = await self._fetch(query)
        parsed = (parse(e) for e in elements)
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


def _hours(tags: dict[str, Any]) -> str | None:
    hours = tags.get("opening_hours")
    return str(hours)[:_HOURS_MAX_LENGTH] if hours else None


def _distance_m(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    a = (
        math.sin((p2 - p1) / 2) ** 2
        + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    )
    return 2 * EARTH_RADIUS_M * math.asin(math.sqrt(a))


def _parse_candidate(element: Any, lon: float, lat: float) -> HoursCandidate | None:
    """Untrusted provider data: anything malformed, untagged or unnamed is dropped."""
    try:
        kind, osm_id = element["type"], int(element["id"])
        tags = element["tags"]
        if kind not in ("node", "way", "relation") or not isinstance(tags, dict):
            return None
        name = str(tags.get("name") or "").strip()
        if not name:
            return None
        pos = element if kind == "node" else element["center"]
        plat, plon = float(pos["lat"]), float(pos["lon"])
        if not (-180 <= plon <= 180 and -90 <= plat <= 90):
            return None
        return HoursCandidate(
            osm_id=f"{kind}/{osm_id}",
            name=name[:300],
            opening_hours=_hours(tags),
            distance_m=_distance_m(lon, lat, plon, plat),
        )
    except KeyError, TypeError, ValueError, AttributeError:
        return None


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


def _is_emission_zone(tags: dict[str, Any]) -> bool:
    """`boundary=low_emission_zone`, or `boundary=limited_traffic` that is tagged as an
    emission zone (low_emission_zone=yes or any tag key mentioning emission)."""
    boundary = tags.get("boundary")
    if boundary == "low_emission_zone":
        return True
    if boundary != "limited_traffic":
        return False
    if tags.get("low_emission_zone") == "yes":
        return True
    return any("emission" in str(k) and tags[k] != "no" for k in tags)


def _geom_points(geometry: Any) -> list[LonLat] | None:
    """An Overpass `geometry` list as (lon, lat) points; None when malformed or too short."""
    if not isinstance(geometry, list) or len(geometry) > MAX_ZONE_POINTS:
        return None
    try:
        points = [(float(g["lon"]), float(g["lat"])) for g in geometry]
    except KeyError, TypeError, ValueError, OverflowError:
        return None
    if len(points) < 2 or not all(
        math.isfinite(x) and math.isfinite(y) and -180 <= x <= 180 and -90 <= y <= 90
        for x, y in points
    ):
        return None
    return points


def _zone_website(tags: dict[str, Any]) -> str | None:
    value = str(tags.get("website") or tags.get("contact:website") or "").strip()
    if len(value) <= MAX_ZONE_WEBSITE_LENGTH and value.lower().startswith(("http://", "https://")):
        return value
    return None


def _parse_emission_zone(element: Any) -> EmissionZoneResult | None:
    """Untrusted provider data: anything malformed or without geometry is dropped."""
    try:
        kind, osm_id = element["type"], int(element["id"])
        tags = element["tags"]
        if kind not in ("relation", "way") or not isinstance(tags, dict):
            return None
        if not _is_emission_zone(tags):
            return None
        rings: list[EmissionZoneRing] = []
        if kind == "way":
            points = _geom_points(element.get("geometry"))
            if points:
                rings.append(EmissionZoneRing("outer", points))
        else:
            members = element.get("members")
            if not isinstance(members, list):
                return None
            total = 0
            for member in members[:MAX_ZONE_MEMBERS]:
                if not isinstance(member, dict) or member.get("type") != "way":
                    continue
                role = member.get("role")
                points = _geom_points(member.get("geometry"))
                if role in ("outer", "inner") and points:
                    rings.append(EmissionZoneRing(role, points))
                    total += len(points)
                    if total > MAX_ZONE_POINTS:
                        return None
            if not any(r.role == "outer" for r in rings):
                return None
        if not rings:
            return None
        name = clean_text(str(tags.get("name") or ""))[:MAX_ZONE_NAME_LENGTH].strip()
        return EmissionZoneResult(
            osm_ref=f"{kind}/{osm_id}",
            kind=str(tags["boundary"]),
            name=name or None,
            website=_zone_website(tags),
            tags_country=normalize_country(tags.get("addr:country")),
            rings=rings,
        )
    except KeyError, TypeError, ValueError, AttributeError, OverflowError:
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
    if tourism in ("hotel", "motel"):
        return PoiCategory.HOTEL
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


def _indoor_category(tags: dict[str, Any]) -> PoiCategory | None:
    """The one indoor category of an element (see `_INDOOR_SELECTORS`), else None."""
    tourism, amenity, leisure = tags.get("tourism"), tags.get("amenity"), tags.get("leisure")
    if tourism in ("museum", "gallery"):
        return PoiCategory.MUSEUM
    if tourism == "aquarium":
        return PoiCategory.AQUARIUM
    if amenity == "cinema":
        return PoiCategory.CINEMA
    if amenity == "library":
        return PoiCategory.LIBRARY
    if tags.get("shop") == "mall":
        return PoiCategory.MALL
    if amenity == "public_bath" and tags.get("bath:type") == "thermal":
        return PoiCategory.THERMAL_BATH
    covered = "yes" in (tags.get("indoor"), tags.get("covered"))
    sports = {s.strip() for s in str(tags.get("sport") or "").split(";")}
    if covered and (
        leisure == "swimming_pool"
        or (leisure in ("sports_centre", "water_park") and "swimming" in sports)
    ):
        return PoiCategory.INDOOR_POOL
    if leisure == "sports_centre" and "climbing" in sports:
        return PoiCategory.CLIMBING_HALL
    if amenity == "marketplace" and (covered or tags.get("building") not in (None, "no")):
        return PoiCategory.COVERED_MARKET
    return None


def _parse_indoor_element(element: Any) -> PoiResult | None:
    """Like `_parse_element`, with the indoor classifier; a name is always required."""
    result = _parse_element(element, _indoor_category)
    return result if result is not None and result.name else None


def _parse_element(
    element: Any,
    classify: Callable[[dict[str, Any]], PoiCategory | None] = _category,
) -> PoiResult | None:
    """Untrusted provider data: anything malformed or incomplete is dropped."""
    try:
        kind, osm_id = element["type"], int(element["id"])
        if kind not in ("node", "way"):
            return None
        tags = element["tags"]
        if not isinstance(tags, dict):
            return None
        category = classify(tags)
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
