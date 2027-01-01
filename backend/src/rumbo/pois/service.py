import math
from collections.abc import Awaitable, Callable, Hashable, Sequence
from typing import Protocol

from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from tzfpy import get_tz

from rumbo.common.geo import EARTH_RADIUS_M
from rumbo.common.text import clean_text
from rumbo.common.ttl_cache import TtlCache
from rumbo.integrations.country import UNKNOWN_COUNTRY, country_for_point
from rumbo.integrations.geocoding import GeocodedPlace
from rumbo.integrations.geocoding.base import valid_bbox
from rumbo.integrations.pois import PoiCategory, PoiResult, PoiSource
from rumbo.integrations.routing import Router
from rumbo.pois.place_names import language_of
from rumbo.pois.schemas import PlaceOut, PoiOut, PoiServicesOut
from rumbo.trips.models import Place

_PENDING = "origin_reroutes"


def _apply(place: Place, g: GeocodedPlace) -> None:
    place.name = g.name or place.name
    place.location = (g.longitude, g.latitude)
    place.address = g.address
    place.country_code = g.country_code
    place.timezone = g.timezone
    place.category = g.category
    place.bbox = valid_bbox(g.bbox, allow_crossing=True)
    place.deleted_at = None


def to_out(place: Place, lang: str | None = None) -> PlaceOut:
    """The place as the client sees it, named in `lang` when a name in that language is stored."""
    lon, lat = place.location
    return PlaceOut(
        id=place.id,
        name=(place.names or {}).get(language_of(lang) or "") or place.name,
        longitude=lon,
        latitude=lat,
        address=place.address,
        country_code=place.country_code,
        timezone=place.timezone,
        category=place.category,
        bbox=place.bbox,
    )


async def _get_by_ref(session: AsyncSession, ref: str) -> Place | None:
    # Includes soft-deleted rows: uq_places_external_ref is not partial.
    return await session.scalar(select(Place).where(Place.external_ref == ref))


async def _origin_moved(session: AsyncSession, place: Place) -> None:
    """A revived place moved: trips using it as origin drop their origin legs in the caller's
    transaction (so no stale geometry is ever committed). The pairs to route wait in
    `session.info` for `reroute_pending` after the caller's commit."""
    from rumbo.trips import legs  # trips imports pois; keep the edge lazy

    moved = await legs.on_place_moved(session, place.id)
    if moved:
        session.info.setdefault(_PENDING, []).extend(moved)


async def reroute_pending(session: AsyncSession, router: Router) -> None:
    """Route the origin legs dropped by `upsert_places`; call after the commit. Callers that
    skip it leave the legs uncomputed (filled by POST /legs/recompute)."""
    from rumbo.trips import legs

    for trip, pairs in session.info.pop(_PENDING, []):
        await legs.compute(session, trip, router, pairs)


async def upsert_places(
    session: AsyncSession, results: list[GeocodedPlace], lang: str | None = None
) -> list[Place]:
    """Store provider results once (keyed by `external_ref`) and return the shared rows.

    Existing live rows are reused, with their opening hours refreshed when the provider sends
    them; a soft-deleted row is revived and refreshed. `lang` is the language of the result
    names (a locale or two letters): the name is stored under it in `names`, so a reader in
    another language later gets theirs instead of the first one stored.
    """
    places: list[Place] = []
    for g in results:
        place = await _get_by_ref(session, g.external_ref)
        if place is None:
            place = Place(external_ref=g.external_ref, **_fields(g))
            try:
                async with session.begin_nested():
                    session.add(place)
            except IntegrityError:
                # Lost a race with another request inserting the same ref: use theirs.
                place = await _get_by_ref(session, g.external_ref)
                if place is None:
                    raise
        _remember_name(place, g.name, lang)
        if place.deleted_at is not None:
            old_location = place.location
            _apply(place, g)
            if place.location != old_location:
                await _origin_moved(session, place)
        if place.country_code == UNKNOWN_COUNTRY:
            # Stored before POI places resolved a country: fix it on reuse.
            known = g.country_code if g.country_code != UNKNOWN_COUNTRY else None
            lon, lat = place.location
            place.country_code = known or country_for_point(lon, lat) or UNKNOWN_COUNTRY
        if g.opening_hours is not None:
            # Hours change at the provider; a result without hours keeps what is stored.
            place.opening_hours = g.opening_hours
        if (bbox := valid_bbox(g.bbox, allow_crossing=True)) is not None:
            # Same rule for the area box: a result without one keeps what is stored.
            place.bbox = bbox
        places.append(place)
    await session.flush()
    return places


def _remember_name(place: Place, name: str, lang: str | None) -> None:
    key = language_of(lang)
    if not name or not key:
        return
    if not place.name:
        place.name = name
    if (place.names or {}).get(key) != name:
        place.names = {
            **(place.names or {}),
            key: name,
        }  # a new dict: JSONB is not mutation-tracked


def _fields(g: GeocodedPlace) -> dict[str, object]:
    return {
        "name": g.name,
        "location": (g.longitude, g.latitude),
        "address": g.address,
        "country_code": g.country_code,
        "timezone": g.timezone,
        "category": g.category,
        "opening_hours": g.opening_hours,
        "bbox": valid_bbox(g.bbox, allow_crossing=True),
    }


# --- POI search (Overpass) -------------------------------------------------------------------

POI_LIMIT = 50  # per category; a result this long may be truncated and is never cached
POI_CACHE_TTL = 24 * 3600
POI_CACHE_SIZE = 512

# Explore queries inside a place's bounding box only when it is city-sized; a larger box (a
# region or country) would be too heavy for Overpass and too wide to be useful, so those fall
# back to point + radius.
MAX_EXPLORE_BBOX_KM = 30

PoiCache = TtlCache[list[PoiResult]]


def bbox_span_km(box: tuple[float, float, float, float]) -> tuple[float, float]:
    """Approximate (east-west, north-south) extent of a box in km, measured at its mid latitude."""
    min_lon, min_lat, max_lon, max_lat = box
    height = (max_lat - min_lat) * 111.32
    lon_span = max_lon - min_lon if max_lon >= min_lon else max_lon + 360 - min_lon
    width = lon_span * 111.32 * math.cos(math.radians((min_lat + max_lat) / 2))
    return width, height


def explore_bbox(
    bbox: tuple[float, float, float, float] | None,
) -> tuple[float, float, float, float] | None:
    """The box to search inside, or None (use point + radius) when absent or over the cap."""
    if bbox is None or bbox[0] > bbox[2]:
        # No box, or one crossing the antimeridian (Overpass cannot take it): point + radius.
        return None
    width, height = bbox_span_km(bbox)
    if width > MAX_EXPLORE_BBOX_KM or height > MAX_EXPLORE_BBOX_KM:
        return None
    return bbox


def clip_bbox_to_radius(
    bbox: tuple[float, float, float, float], point: tuple[float, float], radius_m: int
) -> tuple[float, float, float, float]:
    """The box intersected with the square of half-width `radius_m` around `point`, so the
    provider's result cap applies to the part of the city near the anchor. An anchor outside
    the box (empty intersection) keeps the whole box."""
    lon, lat = point
    dlat = radius_m / 111_320
    dlon = radius_m / (111_320 * max(math.cos(math.radians(lat)), 0.01))
    clipped = (
        max(bbox[0], lon - dlon),
        max(bbox[1], lat - dlat),
        min(bbox[2], lon + dlon),
        min(bbox[3], lat + dlat),
    )
    if clipped[0] >= clipped[2] or clipped[1] >= clipped[3]:
        return bbox
    return clipped


class _LonLat(Protocol):
    @property
    def longitude(self) -> float: ...

    @property
    def latitude(self) -> float: ...


def sort_by_distance[P: _LonLat](pois: Sequence[P], point: tuple[float, float]) -> list[P]:
    """Nearest to `point` first (equirectangular distance; enough for ordering)."""
    lon, lat = point
    k = math.cos(math.radians(lat))
    return sorted(pois, key=lambda p: ((p.longitude - lon) * k) ** 2 + (p.latitude - lat) ** 2)


def new_cache() -> PoiCache:
    return TtlCache(POI_CACHE_TTL, POI_CACHE_SIZE)


async def find_pois(
    db: AsyncSession,
    source: PoiSource,
    cache: PoiCache,
    categories: list[PoiCategory],
    *,
    cache_key: Hashable,
    search: Callable[[PoiSource, list[PoiCategory], int], Awaitable[list[PoiResult]]],
    cache_capped: bool = False,
    named_only: bool = False,
) -> list[PoiOut]:
    """Search each category on its own (so one cannot crowd out another under the provider's
    result cap), then store everything in `places` in one go. A provider failure raises
    `PoiError` before anything is written; failed and possibly truncated answers are not cached,
    unless `cache_capped` (a capped answer is then stored as is). The cache keeps the raw answer
    (unnamed rows included, shared with /places/nearby); `named_only` drops unnamed rows only
    from the returned list."""
    found: list[PoiResult] = []
    for category in dict.fromkeys(categories):
        key = (cache_key, category)
        results = cache.get(key)
        if results is None:
            answer = await search(source, [category], POI_LIMIT)
            results = [r for r in answer if r.category == category]
            # Sources that report truncation (Overpass: raw count hit the cap) win; the length
            # check covers sources that do not.
            capped = getattr(answer, "truncated", False) or len(results) >= POI_LIMIT
            if cache_capped or not capped:
                cache.set(key, results)
        found.extend(results)
    unique = list({r.osm_id: r for r in found}.values())
    if named_only:
        unique = [r for r in unique if r.name and clean_text(r.name)]
    prepared = [(r, g) for r in unique if (g := _to_geocoded(r)) is not None]
    places = await upsert_places(db, [g for _, g in prepared])
    out: list[PoiOut] = []
    for (r, _), place in zip(prepared, places, strict=True):
        out.append(
            PoiOut(
                **to_out(place).model_dump(),
                opening_hours=place.opening_hours,
                details=r.details,
                services=(
                    None
                    if r.services is None
                    else PoiServicesOut.model_validate(r.services, from_attributes=True)
                ),
            )
        )
    await db.flush()
    return out


def _to_geocoded(r: PoiResult) -> GeocodedPlace | None:
    timezone = get_tz(r.longitude, r.latitude)
    if not timezone:
        return None
    return GeocodedPlace(
        name=clean_text(r.name or ""),
        longitude=r.longitude,
        latitude=r.latitude,
        address=None,
        country_code=(
            r.country_code or country_for_point(r.longitude, r.latitude) or UNKNOWN_COUNTRY
        ),
        timezone=timezone,
        category=r.category.value,
        external_ref=f"osm:{r.osm_id}",
        opening_hours=r.opening_hours,
    )


DEDUPE_RADIUS_M = 100


def _haversine_m(lon1: float, lat1: float, lon2: float, lat2: float) -> float:
    p1, p2 = math.radians(lat1), math.radians(lat2)
    h = (
        math.sin((p2 - p1) / 2) ** 2
        + math.cos(p1) * math.cos(p2) * math.sin(math.radians(lon2 - lon1) / 2) ** 2
    )
    return 2 * EARTH_RADIUS_M * math.asin(math.sqrt(h))


def _name_key(name: str) -> str:
    return " ".join(name.casefold().split())


def rank_search_results(results: Sequence[GeocodedPlace]) -> list[GeocodedPlace]:
    """Order search results by provider importance (best first; settlements before other places
    with the same score; no score last) and drop later results with the same name within
    `DEDUPE_RADIUS_M` of a kept one. Stable: equal results keep the provider's order."""
    ranked = sorted(
        results,
        key=lambda p: (-(p.importance if p.importance is not None else -1.0), not p.settlement),
    )
    kept: list[GeocodedPlace] = []
    for place in ranked:
        key = _name_key(place.name)
        if any(
            _name_key(k.name) == key
            and _haversine_m(k.longitude, k.latitude, place.longitude, place.latitude)
            <= DEDUPE_RADIUS_M
            for k in kept
        ):
            continue
        kept.append(place)
    return kept
