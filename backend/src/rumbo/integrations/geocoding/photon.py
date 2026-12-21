import logging
from typing import Annotated, Any

import httpx
from fastapi import Depends
from tzfpy import get_tz

from rumbo.common.text import clean_text
from rumbo.config import Settings, get_settings
from rumbo.integrations.daily_cap import DailyCap, shared_cap
from rumbo.integrations.geocoding.base import (
    GeocodedPlace,
    GeocodingDailyLimitError,
    GeocodingError,
)

logger = logging.getLogger(__name__)

# OSM `tourism` values that count as lodging; shared with the Overpass name search.
ACCOMMODATION_TYPES = (
    "hotel",
    "hostel",
    "guest_house",
    "motel",
    "apartment",
    "camp_site",
    "caravan_site",
    "alpine_hut",
)
MAX_RESULTS = 10
# Photon supports default, en, de, fr and it for localized names; we offer en, de and fr.
_LANGS = ("en", "de", "fr")  # es (and others) fall back to "en": Photon has no Spanish names
_OSM_TYPES = {"N": "node", "W": "way", "R": "relation"}


class PhotonAccommodationSearch:
    """Photon (OSM) lodging search by name. The URL comes from server config only."""

    def __init__(
        self,
        url: str,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        timeout: float = 5,
        daily_cap: DailyCap | None = None,
    ) -> None:
        self._daily_cap = daily_cap or DailyCap(2**31)
        self._url = url.rstrip("/")
        self._transport = transport
        self._timeout = timeout

    def __repr__(self) -> str:
        return "PhotonAccommodationSearch()"

    async def search(
        self,
        query: str,
        near: tuple[float, float] | None = None,
        *,
        lang: str = "en",
        limit: int = MAX_RESULTS,
    ) -> list[GeocodedPlace]:
        """Lodging named like `query`; `near` is a (longitude, latitude) bias."""
        text = query.strip()
        if not text:
            return []
        wanted = max(1, min(limit, MAX_RESULTS))
        params: list[tuple[str, str | int | float | bool | None]] = [
            ("q", text[:200]),
            # Over-fetch: the type filter is repeated client-side and drops the odd feature.
            ("limit", str(wanted * 2)),
            ("lang", lang if lang in _LANGS else "en"),
        ]
        if near is not None:
            params += [("lon", str(near[0])), ("lat", str(near[1]))]
        params += [("osm_tag", f"tourism:{t}") for t in ACCOMMODATION_TYPES]
        if not self._daily_cap.take():
            raise GeocodingDailyLimitError("Lodging search daily limit reached")
        try:
            async with httpx.AsyncClient(transport=self._transport, timeout=self._timeout) as c:
                response = await c.get(f"{self._url}/api", params=params)
        except httpx.HTTPError as exc:
            logger.warning("Photon request failed: %s", type(exc).__name__)
            raise GeocodingError("Lodging search unavailable") from None
        if response.status_code != httpx.codes.OK:
            logger.warning("Photon returned status %s", response.status_code)
            raise GeocodingError("Lodging search unavailable")
        try:
            features = response.json()["features"]
            if not isinstance(features, list):
                raise TypeError
        except ValueError, KeyError, TypeError:
            raise GeocodingError("Lodging search returned an invalid response") from None
        places = (_parse_feature(f) for f in features)
        return [p for p in places if p is not None][:wanted]


def _parse_feature(feature: Any) -> GeocodedPlace | None:
    """Untrusted provider data: anything malformed or incomplete is dropped."""
    try:
        props = feature["properties"]
        if props.get("osm_key") != "tourism" or props.get("osm_value") not in ACCOMMODATION_TYPES:
            return None
        lon, lat = (float(v) for v in feature["geometry"]["coordinates"][:2])
        name = clean_text(str(props["name"]))
        osm_type = _OSM_TYPES[str(props["osm_type"]).upper()]
        osm_id = int(props["osm_id"])
        country = props.get("countrycode")
        if not name or not (-180 <= lon <= 180 and -90 <= lat <= 90):
            return None
        if not (isinstance(country, str) and len(country) == 2 and country.isalpha()):
            return None
        timezone = get_tz(lon, lat)
        if not timezone:
            return None
        return GeocodedPlace(
            name=name[:300],
            longitude=lon,
            latitude=lat,
            address=_address(props),
            country_code=country.upper(),
            timezone=timezone,
            category=str(props["osm_value"]),
            external_ref=f"osm:{osm_type}/{osm_id}",
        )
    except KeyError, IndexError, TypeError, ValueError, AttributeError:
        return None


def _address(props: dict[str, Any]) -> str | None:
    street = " ".join(str(props[k]) for k in ("street", "housenumber") if props.get(k))
    town = " ".join(str(props[k]) for k in ("postcode", "city") if props.get(k))
    text = ", ".join(part for part in (street, town) if part)
    return text[:300] or None


def get_accommodation_search(
    settings: Annotated[Settings, Depends(get_settings)],
) -> PhotonAccommodationSearch | None:
    """FastAPI dependency (override in tests). None while PHOTON_URL is unset (Photon off)."""
    if not settings.photon_url:
        return None
    return PhotonAccommodationSearch(
        settings.photon_url,
        timeout=settings.photon_timeout,
        daily_cap=shared_cap("photon", settings.poi_daily_limit),
    )
