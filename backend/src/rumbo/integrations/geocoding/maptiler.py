import logging
import math
import re
from typing import Annotated, Any
from urllib.parse import quote

import httpx
from fastapi import Depends
from tzfpy import get_tz

from rumbo.common.text import clean_text
from rumbo.config import Settings, get_settings
from rumbo.integrations.daily_cap import DailyCap, shared_cap
from rumbo.integrations.geocoding.base import (
    BBox,
    GeocodedPlace,
    GeocodingDailyLimitError,
    GeocodingError,
    GeocodingNotConfiguredError,
    SearchScope,
    valid_bbox,
)

_LANG_RE = re.compile(r"[a-z]{2}")

logger = logging.getLogger(__name__)
# httpx logs every request URL at INFO, and MapTiler takes the key as a query parameter.
logging.getLogger("httpx").setLevel(logging.WARNING)

BASE_URL = "https://api.maptiler.com/geocoding"
MAX_RESULTS = 10
# Always sent explicitly: relying on MapTiler's default type set misses named POIs (zoos, museums).
SEARCH_TYPES = (
    "country,region,subregion,county,joint_municipality,joint_submunicipality,"
    "municipality,municipal_district,locality,neighbourhood,place,postal_code,"
    "address,road,poi"
)
# Cities, towns, villages and districts only (for picking a stay's place).
SETTLEMENT_TYPES = (
    "joint_municipality,joint_submunicipality,municipality,municipal_district,"
    "locality,neighbourhood,place"
)
# Big cities come back as administrative areas (Beijing, Hamburg: region; Xi'an: subregion). So do
# provinces and states; only those the provider designates as a city count as one.
ADMIN_CITY_TYPES = "region,subregion,county"


class MapTilerGeocoder:
    """MapTiler forward geocoding. The key is only sent upstream; never logged or put in errors."""

    def __init__(
        self,
        api_key: str | None,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        timeout: float = 10,
        daily_cap: DailyCap | None = None,
    ) -> None:
        self._daily_cap = daily_cap or DailyCap(2**31)
        self._api_key = api_key
        self._transport = transport
        self._timeout = timeout

    def __repr__(self) -> str:
        return "MapTilerGeocoder()"

    async def search(
        self,
        query: str,
        near: tuple[float, float] | None = None,
        bbox: BBox | None = None,
        scope: SearchScope | None = None,
        lang: str | None = None,
    ) -> list[GeocodedPlace]:
        if not self._api_key:
            raise GeocodingNotConfiguredError("Place search is not configured")
        if not self._daily_cap.take():
            raise GeocodingDailyLimitError("Place search daily limit reached")
        params: dict[str, str] = {
            "key": self._api_key,
            "limit": str(MAX_RESULTS),
            "types": (
                f"{ADMIN_CITY_TYPES},{SETTLEMENT_TYPES}" if scope == "settlement" else SEARCH_TYPES
            ),
        }
        if lang is not None and _LANG_RE.fullmatch(lang):
            params["language"] = lang
        if near is not None:
            params["proximity"] = f"{near[0]},{near[1]}"
        if bbox is not None and (box := valid_bbox(bbox)) is not None:
            params["bbox"] = ",".join(str(v) for v in box)
        url = f"{BASE_URL}/{quote(query, safe='')}.json"
        try:
            async with httpx.AsyncClient(transport=self._transport, timeout=self._timeout) as c:
                response = await c.get(url, params=params)
        except httpx.HTTPError as exc:
            # Request errors can carry the URL (with the key): log only the type.
            logger.warning("MapTiler request failed: %s", type(exc).__name__)
            raise GeocodingError("Geocoding provider unavailable") from None
        if response.status_code != httpx.codes.OK:
            logger.warning("MapTiler returned status %s", response.status_code)
            raise GeocodingError("Geocoding provider unavailable")
        try:
            body = response.json()
            features = body["features"]
            if not isinstance(features, list):
                raise TypeError
        except ValueError, KeyError, TypeError:
            raise GeocodingError("Geocoding provider returned an invalid response") from None
        places = (_parse_feature(f) for f in features)
        return [p for p in places if p is not None and (scope != "settlement" or p.settlement)]


_SETTLEMENT_TYPES = frozenset(SETTLEMENT_TYPES.split(","))
_ADMIN_CITY_TYPES = frozenset(ADMIN_CITY_TYPES.split(","))


def _importance(feature: dict[str, Any]) -> float | None:
    value = feature.get("relevance")
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return None
    return float(value)


def _parse_feature(feature: Any) -> GeocodedPlace | None:
    """Untrusted provider data: anything malformed or incomplete is dropped."""
    try:
        center = feature["center"]
        lon, lat = float(center[0]), float(center[1])
        name = clean_text(str(feature["text"]))
        ref = str(feature["id"])
        country = _country_code(feature)
        if not name or not country or not (-180 <= lon <= 180 and -90 <= lat <= 90):
            return None
        timezone = get_tz(lon, lat)
        if not timezone:
            return None
        categories = (feature.get("properties") or {}).get("categories")
        category = str(categories[0]) if isinstance(categories, list) and categories else None
        # A settlement stores its place type (municipality, locality, ...; "city" for a city that
        # is an admin area) so consumers can tell a city from a POI; the provider's POI categories
        # only describe non-settlements.
        if settlement := _settlement_type(feature):
            category = settlement
        address = feature.get("place_name")
        return GeocodedPlace(
            name=name[:300],
            longitude=lon,
            latitude=lat,
            address=str(address) if address else None,
            country_code=country.upper(),
            timezone=timezone,
            category=category[:50] if category else None,
            external_ref=f"maptiler:{ref}"[:100],
            bbox=valid_bbox(feature.get("bbox"), allow_crossing=True),
            importance=_importance(feature),
            settlement=settlement is not None,
        )
    except KeyError, IndexError, TypeError, ValueError, AttributeError:
        return None


def _settlement_type(feature: dict[str, Any]) -> str | None:
    types = feature.get("place_type")
    if not isinstance(types, list):
        return None
    if found := next((t for t in types if t in _SETTLEMENT_TYPES), None):
        return str(found)
    designation = (feature.get("properties") or {}).get("place_designation")
    if designation == "city" and any(t in _ADMIN_CITY_TYPES for t in types):
        return "city"
    return None


def _country_code(feature: dict[str, Any]) -> str | None:
    candidates = [(feature.get("properties") or {}).get("country_code")]
    candidates += [
        c.get("country_code")
        for c in feature.get("context") or []
        if str(c.get("id", "")).startswith("country")
    ]
    for code in candidates:
        if isinstance(code, str) and len(code) == 2 and code.isalpha():
            return code
    return None


def get_geocoder(settings: Annotated[Settings, Depends(get_settings)]) -> MapTilerGeocoder:
    """FastAPI dependency (override in tests). Without a key, `search` raises."""
    key = settings.maptiler_key
    return MapTilerGeocoder(
        key.get_secret_value() if key else None,
        daily_cap=shared_cap("geocoding", settings.geocoding_daily_limit),
    )
