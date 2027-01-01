"""Lodging search by name: Photon (when configured) or the Overpass name search, plus MapTiler
address results, merged and stored in the shared place cache. Reusable by other features."""

from dataclasses import dataclass
from typing import Protocol

from sqlalchemy.ext.asyncio import AsyncSession
from tzfpy import get_tz

from rumbo.common.text import clean_text
from rumbo.common.ttl_cache import TtlCache
from rumbo.integrations.country import UNKNOWN_COUNTRY, country_for_point
from rumbo.integrations.geocoding import (
    GeocodedPlace,
    Geocoder,
    GeocodingError,
    PhotonAccommodationSearch,
)
from rumbo.integrations.geocoding.photon import ACCOMMODATION_TYPES
from rumbo.integrations.pois import PoiError, PoiRateLimitedError
from rumbo.integrations.pois.overpass import LodgingResult
from rumbo.pois.schemas import AccommodationOut
from rumbo.pois.service import to_out, upsert_places

MAX_RESULTS = 10
OVERPASS_RADIUS_M = 10_000
CACHE_TTL = 300
CACHE_SIZE = 256
ADDRESS_KIND = "address"

BBox = tuple[float, float, float, float]
Entry = tuple[GeocodedPlace, str]
AccommodationCache = TtlCache[list[Entry]]


class LodgingNameSearch(Protocol):
    async def search_lodging_by_name(
        self, name: str, point: tuple[float, float], radius_m: int, limit: int | None = None
    ) -> list[LodgingResult]: ...


class AccommodationUnavailableError(Exception):
    """Every source that was tried failed."""


class AccommodationRateLimitedError(AccommodationUnavailableError):
    def __init__(self, retry_after: int | None = None) -> None:
        super().__init__("Lodging provider is busy")
        self.retry_after = retry_after


def new_cache() -> AccommodationCache:
    return TtlCache(CACHE_TTL, CACHE_SIZE)


@dataclass
class _Outcome:
    entries: list[Entry]
    failed: bool = False
    retry_after: int | None = None
    rate_limited: bool = False


def _inside(box: BBox | None, lon: float, lat: float) -> bool:
    return box is None or (box[0] <= lon <= box[2] and box[1] <= lat <= box[3])


def _from_lodging(r: LodgingResult) -> GeocodedPlace | None:
    timezone = get_tz(r.longitude, r.latitude)
    if not timezone or not clean_text(r.name):
        return None
    return GeocodedPlace(
        name=r.name,
        longitude=r.longitude,
        latitude=r.latitude,
        address=None,
        country_code=r.country_code
        or country_for_point(r.longitude, r.latitude)
        or UNKNOWN_COUNTRY,
        timezone=timezone,
        category=r.tourism,
        external_ref=f"osm:{r.osm_id}",
    )


def _kind(place: GeocodedPlace) -> str:
    return place.category if place.category in ACCOMMODATION_TYPES else ADDRESS_KIND


async def _lodging(
    query: str,
    near: tuple[float, float],
    bbox: BBox | None,
    lang: str,
    photon: PhotonAccommodationSearch | None,
    overpass: LodgingNameSearch,
) -> _Outcome:
    try:
        if photon is not None:
            found = await photon.search(query, near, lang=lang, limit=MAX_RESULTS)
        else:
            raw = await overpass.search_lodging_by_name(query, near, OVERPASS_RADIUS_M, MAX_RESULTS)
            found = [g for r in raw if (g := _from_lodging(r)) is not None]
    except PoiRateLimitedError as exc:
        return _Outcome([], failed=True, rate_limited=True, retry_after=exc.retry_after)
    except PoiError, GeocodingError:
        return _Outcome([], failed=True)
    return _Outcome([(g, _kind(g)) for g in found if _inside(bbox, g.longitude, g.latitude)])


async def _addresses(
    query: str, near: tuple[float, float], bbox: BBox | None, lang: str, geocoder: Geocoder
) -> _Outcome:
    try:
        found = await geocoder.search(query, near, bbox, None, lang=lang)
    except GeocodingError:  # includes "not configured"
        return _Outcome([], failed=True)
    return _Outcome([(g, _kind(g)) for g in found])


def _merge(lodging: list[Entry], addresses: list[Entry]) -> list[Entry]:
    seen: set[str] = set()
    merged: list[Entry] = []
    ordered = (
        lodging
        + [e for e in addresses if e[1] != ADDRESS_KIND]
        + [e for e in addresses if e[1] == ADDRESS_KIND]
    )
    for place, kind in ordered:
        if place.external_ref not in seen:
            seen.add(place.external_ref)
            merged.append((place, kind))
    return merged[:MAX_RESULTS]


def clean_query(query: str) -> str:
    """The search text without control characters (the Overpass name pattern rejects them)."""
    return "".join(" " if ord(ch) < 32 or ord(ch) == 127 else ch for ch in query).strip()


async def search_accommodation(
    session: AsyncSession,
    *,
    query: str,
    near: tuple[float, float],
    bbox: BBox | None,
    lang: str,
    photon: PhotonAccommodationSearch | None,
    overpass: LodgingNameSearch,
    geocoder: Geocoder,
    cache: AccommodationCache,
) -> list[AccommodationOut]:
    """Lodging first, then addresses, deduped by `external_ref`, max `MAX_RESULTS`, stored in
    the shared place cache. One failing source degrades to the other; all failing raises
    `AccommodationUnavailableError` (`AccommodationRateLimitedError` when a provider rate limit
    was among the failures). The caller commits."""
    text = clean_query(query)
    if not text:
        return []
    key = (text.casefold(), round(near[0], 2), round(near[1], 2), bbox, lang)
    entries = cache.get(key)
    if entries is None:
        lodging = await _lodging(text, near, bbox, lang, photon, overpass)
        addresses = await _addresses(text, near, bbox, lang, geocoder)
        if lodging.failed and addresses.failed:
            if lodging.rate_limited:
                raise AccommodationRateLimitedError(lodging.retry_after)
            raise AccommodationUnavailableError("All lodging sources failed")
        entries = _merge(lodging.entries, addresses.entries)
        if not (lodging.failed or addresses.failed):
            cache.set(key, entries)
    places = await upsert_places(session, [g for g, _ in entries], lang)
    return [
        AccommodationOut(**to_out(p, lang).model_dump(), kind=kind)
        for (_, kind), p in zip(entries, places, strict=True)
    ]
