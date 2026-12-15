import uuid
from collections.abc import Awaitable, Callable, Hashable
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings.deps import AiAccess, optional_ai
from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.common.errors import CodedHTTPException
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings, get_settings
from rumbo.integrations.daily_cap import DAILY_RETRY_AFTER, shared_cap
from rumbo.integrations.geocoding import (
    Geocoder,
    GeocodingDailyLimitError,
    GeocodingError,
    GeocodingNotConfiguredError,
    PhotonAccommodationSearch,
    get_accommodation_search,
    get_geocoder,
)
from rumbo.integrations.geocoding.base import SearchScope, valid_bbox
from rumbo.integrations.pois import (
    LonLat,
    PoiCategory,
    PoiDailyLimitError,
    PoiError,
    PoiRateLimitedError,
    PoiResult,
    PoiSource,
    get_poi_source,
)
from rumbo.integrations.pois.overpass import OverpassClient
from rumbo.integrations.routing import Router, get_router
from rumbo.pois.accommodation import (
    AccommodationCache,
    AccommodationRateLimitedError,
    AccommodationUnavailableError,
    search_accommodation,
)
from rumbo.pois.accommodation import new_cache as new_accommodation_cache
from rumbo.pois.ai_hints import ai_hints
from rumbo.pois.charging import ChargerInputError, suggest_chargers
from rumbo.pois.emission_stickers import COUNTRY_STICKERS
from rumbo.pois.hints import build_hints, day_stops
from rumbo.pois.hours_fill import REQUEST_MAX_CALLS, fill_places
from rumbo.pois.indoor import build_indoor_ideas
from rumbo.pois.schemas import (
    AccommodationOut,
    AiHintsOut,
    ChargingSuggestionsOut,
    HintsOut,
    HoursFillOut,
    IndoorIdeasOut,
    PlaceOut,
    PoiOut,
    StickerOut,
    TollCountryOut,
    parse_bbox,
    parse_near,
)
from rumbo.pois.service import (
    PoiCache,
    clip_bbox_to_radius,
    explore_bbox,
    find_pois,
    new_cache,
    rank_search_results,
    reroute_pending,
    sort_by_distance,
    to_out,
    upsert_places,
)
from rumbo.pois.tolls import COUNTRY_TOLLS
from rumbo.trips.access import TripAccess, require_trip_role
from rumbo.trips.models import Day, RouteLeg, Stop

router = APIRouter(prefix="/places", tags=["places"])
trip_router = APIRouter(prefix="/trips", tags=["places"])
tolls_router = APIRouter(prefix="/tolls", tags=["tolls"])
low_emission_router = APIRouter(prefix="/low-emission-zones", tags=["low-emission-zones"])

# The toll table only changes with a release, so clients may keep it for a week.
_TOLLS_CACHE_CONTROL = "private, max-age=604800"

_RATE_WINDOW_SECONDS = 60


def _near(
    near: Annotated[str | None, Query(description="lon,lat bias")] = None,
) -> tuple[float, float] | None:
    if near is None:
        return None
    try:
        return parse_near(near)
    except ValueError:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "near: invalid value") from None


def _bbox(
    bbox: Annotated[
        str | None, Query(description="min_lon,min_lat,max_lon,max_lat of the anchor area")
    ] = None,
) -> tuple[float, float, float, float] | None:
    if bbox is None:
        return None
    try:
        return parse_bbox(bbox)
    except ValueError:
        if valid_bbox(bbox.split(","), allow_crossing=True) is not None:
            # A box crossing the antimeridian is real but cannot bias search or Explore: use
            # the point instead of failing the request.
            return None
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "bbox: invalid value") from None


def _search_rate_limit(
    request: Request,
    user: Annotated[User, Depends(current_user)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> None:
    """Per-user limit on place search (it spends the shared MapTiler quota)."""
    state = request.app.state
    if not hasattr(state, "place_search_limiter"):
        state.place_search_limiter = RateLimiter(
            settings.place_search_rate_limit, _RATE_WINDOW_SECONDS
        )
    if not state.place_search_limiter.allow(str(user.id)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many place searches, try again shortly",
            headers={"Retry-After": str(_RATE_WINDOW_SECONDS)},
        )


@router.get("/search", dependencies=[Depends(_search_rate_limit)])
async def search_places(
    q: Annotated[str, Query(min_length=1, max_length=200)],
    near: Annotated[tuple[float, float] | None, Depends(_near)],
    bbox: Annotated[tuple[float, float, float, float] | None, Depends(_bbox)],
    user: Annotated[User, Depends(current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    geocoder: Annotated[Geocoder, Depends(get_geocoder)],
    route: Annotated[Router, Depends(get_router)],
    scope: Annotated[
        SearchScope | None,
        Query(description="settlement: only cities, towns, villages and districts"),
    ] = None,
) -> list[PlaceOut]:
    try:
        found = await geocoder.search(q, near, explore_bbox(bbox), scope, lang=user.locale[:2])
        results = rank_search_results(found)
    except GeocodingNotConfiguredError:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE, "Place search unavailable"
        ) from None
    except GeocodingDailyLimitError:
        raise CodedHTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "geocoding_daily_limit",
            "The daily place-search limit of this server is reached",
            {"Retry-After": str(DAILY_RETRY_AFTER)},
        ) from None
    except GeocodingError:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Place search failed") from None
    places = await upsert_places(session, results)
    await session.commit()
    await reroute_pending(session, route)
    return [to_out(p) for p in places]


@router.get("/accommodation", dependencies=[Depends(_search_rate_limit)])
async def search_accommodation_places(
    request: Request,
    q: Annotated[str, Query(min_length=1, max_length=200)],
    near: Annotated[str, Query(description="lon,lat of the stay")],
    bbox: Annotated[tuple[float, float, float, float] | None, Depends(_bbox)],
    user: Annotated[User, Depends(current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    geocoder: Annotated[Geocoder, Depends(get_geocoder)],
    overpass: Annotated[OverpassClient, Depends(get_poi_source)],
    photon: Annotated[PhotonAccommodationSearch | None, Depends(get_accommodation_search)],
) -> list[AccommodationOut]:
    try:
        point = parse_near(near)
    except ValueError:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "near: invalid value") from None
    if not q.strip():
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "q: must not be blank")
    state = request.app.state
    if not hasattr(state, "accommodation_cache"):
        state.accommodation_cache = new_accommodation_cache()
    cache: AccommodationCache = state.accommodation_cache
    try:
        results = await search_accommodation(
            session,
            query=q,
            near=point,
            bbox=bbox,
            lang=user.locale[:2],
            photon=photon,
            overpass=overpass,
            geocoder=geocoder,
            cache=cache,
        )
    except AccommodationRateLimitedError as exc:
        headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after is not None else None
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Lodging provider is busy, try again shortly",
            headers,
        ) from None
    except AccommodationUnavailableError:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "Lodging search failed") from None
    await session.commit()
    return results


def _poi_cache(request: Request) -> PoiCache:
    state = request.app.state
    if not hasattr(state, "poi_cache"):
        state.poi_cache = new_cache()
    cache: PoiCache = state.poi_cache
    return cache


def _limiter(request: Request, settings: Settings) -> RateLimiter:
    state = request.app.state
    if not hasattr(state, "poi_limiter"):
        state.poi_limiter = RateLimiter(settings.poi_rate_limit, _RATE_WINDOW_SECONDS)
    limiter: RateLimiter = state.poi_limiter
    return limiter


def _rate_limit(
    request: Request,
    user: Annotated[User, Depends(current_user)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> None:
    """Per-user limit shared by both POI endpoints (they reach the shared Overpass instance)."""
    if not _limiter(request, settings).allow(str(user.id)):
        raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "Too many POI searches")


class _ChargedSource:
    """Wraps a POI source so the per-user limit is charged once, on the first real provider
    call. A request answered fully from the cache never reaches it and costs nothing."""

    def __init__(self, source: PoiSource, charge: Callable[[], None]) -> None:
        self._source = source
        self._charge = charge
        self._charged = False

    def _once(self) -> None:
        if not self._charged:
            self._charged = True
            self._charge()

    async def search_around(
        self, point: LonLat, radius_m: int, categories: list[PoiCategory], limit: int | None = None
    ) -> list[PoiResult]:
        self._once()
        return await self._source.search_around(point, radius_m, categories, limit)

    async def search_indoor(
        self, point: LonLat, radius_m: int, limit: int | None = None
    ) -> list[PoiResult]:
        self._once()
        return await self._source.search_indoor(point, radius_m, limit)

    async def search_bbox(
        self,
        bbox: tuple[float, float, float, float],
        categories: list[PoiCategory],
        limit: int | None = None,
    ) -> list[PoiResult]:
        self._once()
        return await self._source.search_bbox(bbox, categories, limit)

    async def search_along(
        self,
        line: list[LonLat],
        radius_m: int,
        categories: list[PoiCategory],
        limit: int | None = None,
    ) -> list[PoiResult]:
        self._once()
        return await self._source.search_along(line, radius_m, categories, limit)


Categories = Annotated[list[PoiCategory], Query(min_length=1, max_length=len(PoiCategory))]


@router.get("/nearby", dependencies=[Depends(_rate_limit)])
async def nearby_pois(
    near: Annotated[str, Query(description="lon,lat")],
    category: Categories,
    user: Annotated[User, Depends(current_user)],
    session: Annotated[AsyncSession, Depends(get_session)],
    source: Annotated[PoiSource, Depends(get_poi_source)],
    cache: Annotated[PoiCache, Depends(_poi_cache)],
    anchor_bbox: Annotated[tuple[float, float, float, float] | None, Depends(_bbox)],
    radius_km: Annotated[float, Query(ge=0.1, le=50)] = 10,
) -> list[PoiOut]:
    try:
        lon, lat = parse_near(near)
    except ValueError:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "near: invalid value") from None
    # Round to ~1 km so nearby searches share cache entries; query the rounded point so the
    # cached answer matches its key.
    point: LonLat = (round(lon, 2), round(lat, 2))
    radius_m = round(radius_km * 1000)

    # A city-sized area box replaces point + radius; otherwise (no box, or too large) as before.
    box = explore_bbox(anchor_bbox)
    if box is not None:
        # Clip to the radius around the anchor: the provider cap is not distance-sorted.
        box = clip_bbox_to_radius(box, point, radius_m)

    async def search(src: PoiSource, cats: list[PoiCategory], limit: int) -> list[PoiResult]:
        if box is not None:
            found = await _provider_input(src.search_bbox(box, cats, limit))
            return sort_by_distance(found, point)
        return await _provider_input(src.search_around(point, radius_m, cats, limit))

    key = ("bbox", box, point) if box is not None else ("around", point, radius_m)

    # A dense area always hits the cap; caching the capped answer keeps repeats (chip toggles)
    # off the shared provider.
    return await _run(session, source, cache, category, key, search, cache_capped=True)


@trip_router.get("/{trip_id}/pois", dependencies=[Depends(_rate_limit)])
async def trip_pois(
    leg_id: uuid.UUID,
    category: Categories,
    access: Annotated[TripAccess, Depends(require_trip_role("viewer"))],
    session: Annotated[AsyncSession, Depends(get_session)],
    source: Annotated[PoiSource, Depends(get_poi_source)],
    cache: Annotated[PoiCache, Depends(_poi_cache)],
    radius_km: Annotated[float, Query(ge=0.1, le=25)] = 5,
) -> list[PoiOut]:
    """POIs within `radius_km` of one route leg's geometry."""
    leg = await _get_leg(session, access, leg_id)
    line = _line(leg)
    radius_m = round(radius_km * 1000)

    async def search(src: PoiSource, cats: list[PoiCategory], limit: int) -> list[PoiResult]:
        return await _provider_input(src.search_along(line, radius_m, cats, limit))

    # The version changes when the leg is recomputed, which retires the old cache entries.
    key = ("along", leg.id, leg.version, radius_m)
    return await _run(session, source, cache, category, key, search)


async def _get_leg(session: AsyncSession, access: TripAccess, leg_id: uuid.UUID) -> RouteLeg:
    leg = await session.scalar(
        select(RouteLeg).where(
            RouteLeg.id == leg_id,
            RouteLeg.trip_id == access.trip.id,
            RouteLeg.deleted_at.is_(None),
        )
    )
    if leg is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Leg not found")
    return leg


def _provider_failure(exc: PoiError) -> HTTPException:
    """A provider rate limit is a 429 (with Retry-After when the provider gave one); any other
    provider failure is a 502."""
    if isinstance(exc, PoiDailyLimitError):
        return CodedHTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "poi_daily_limit",
            "The daily place-search limit of this server is reached",
            {"Retry-After": str(DAILY_RETRY_AFTER)},
        )
    if isinstance(exc, PoiRateLimitedError):
        headers = {"Retry-After": str(exc.retry_after)} if exc.retry_after is not None else None
        return HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS, "POI provider is busy, try again shortly", headers
        )
    return HTTPException(status.HTTP_502_BAD_GATEWAY, "POI search failed")


def _line(leg: RouteLeg) -> list[LonLat]:
    line = leg.geometry
    if not line or len(line) < 2:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Leg has no route geometry")
    return line


@trip_router.get(
    "/{trip_id}/legs/{leg_id}/charging-suggestions", dependencies=[Depends(_rate_limit)]
)
async def charging_suggestions(
    leg_id: uuid.UUID,
    access: Annotated[TripAccess, Depends(require_trip_role("viewer"))],
    session: Annotated[AsyncSession, Depends(get_session)],
    source: Annotated[PoiSource, Depends(get_poi_source)],
    cache: Annotated[PoiCache, Depends(_poi_cache)],
    radius_km: Annotated[float, Query(ge=0.1, le=25)] = 10,
) -> ChargingSuggestionsOut:
    """Chargers around the point where the trip's EV range runs out on a drive leg."""
    leg = await _get_leg(session, access, leg_id)
    range_km = access.trip.ev_range_km
    if not range_km:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Trip has no EV range")
    if leg.distance_m / 1000 <= range_km:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Leg is within EV range")
    line = _line(leg)
    try:
        # A savepoint so a failure on a later target also discards earlier targets' writes.
        async with session.begin_nested():
            targets = await suggest_chargers(
                session, source, cache, line, range_km, round(radius_km * 1000)
            )
    except PoiError as exc:
        raise _provider_failure(exc) from None
    except ChargerInputError:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Invalid search") from None
    if not targets:
        # The leg's stated distance is over the range but its geometry is not.
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Leg is within EV range")
    await session.commit()
    return ChargingSuggestionsOut(ev_range_km=range_km, targets=targets)


@trip_router.get("/{trip_id}/days/{day_id}/hints")
async def day_hints(
    request: Request,
    user: Annotated[User, Depends(current_user)],
    settings: Annotated[Settings, Depends(get_settings)],
    day_id: uuid.UUID,
    access: Annotated[TripAccess, Depends(require_trip_role("viewer"))],
    session: Annotated[AsyncSession, Depends(get_session)],
    source: Annotated[PoiSource, Depends(get_poi_source)],
    cache: Annotated[PoiCache, Depends(_poi_cache)],
) -> HintsOut:
    """Cheap accommodation near the night's place plus deep links to booking/transport searches."""
    day = await session.scalar(
        select(Day).where(Day.id == day_id, Day.trip_id == access.trip.id, Day.deleted_at.is_(None))
    )
    if day is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")
    try:
        # A savepoint so a failed search never leaves partial writes behind.
        async with session.begin_nested():
            limiter = _limiter(request, settings)

            def charge() -> None:
                if not limiter.allow(str(user.id)):
                    raise HTTPException(status.HTTP_429_TOO_MANY_REQUESTS, "Too many POI searches")

            hints = await build_hints(
                session, _ChargedSource(source, charge), cache, access.trip, day
            )
    except PoiError as exc:
        raise _provider_failure(exc) from None
    await session.commit()
    return hints


@trip_router.get("/{trip_id}/days/{day_id}/indoor-ideas")
async def day_indoor_ideas(
    request: Request,
    user: Annotated[User, Depends(current_user)],
    settings: Annotated[Settings, Depends(get_settings)],
    day_id: uuid.UUID,
    access: Annotated[TripAccess, Depends(require_trip_role("viewer"))],
    session: Annotated[AsyncSession, Depends(get_session)],
    source: Annotated[PoiSource, Depends(get_poi_source)],
    cache: Annotated[PoiCache, Depends(_poi_cache)],
) -> IndoorIdeasOut:
    """Rainy-day ideas: indoor places and cafes near the day's lodging, stay or last stop that are
    open on the day's date. The anchor comes from the server; the per-user limit is charged only
    when a provider call is made."""
    day = await session.scalar(
        select(Day).where(Day.id == day_id, Day.trip_id == access.trip.id, Day.deleted_at.is_(None))
    )
    if day is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")
    limiter = _limiter(request, settings)

    def charge() -> None:
        if not limiter.allow(str(user.id)):
            raise HTTPException(
                status.HTTP_429_TOO_MANY_REQUESTS,
                "Too many POI searches",
                headers={"Retry-After": str(_RATE_WINDOW_SECONDS)},
            )

    try:
        # A savepoint so a failed search never leaves partial writes behind.
        async with session.begin_nested():
            ideas = await build_indoor_ideas(
                session, _ChargedSource(source, charge), cache, access.trip, day
            )
    except PoiError as exc:
        raise _provider_failure(exc) from None
    await session.commit()
    return ideas


@trip_router.post("/{trip_id}/days/{day_id}/hints/ai", dependencies=[Depends(_rate_limit)])
async def day_hints_ai(
    day_id: uuid.UUID,
    access: Annotated[TripAccess, Depends(require_trip_role("viewer"))],
    session: Annotated[AsyncSession, Depends(get_session)],
    source: Annotated[PoiSource, Depends(get_poi_source)],
    cache: Annotated[PoiCache, Depends(_poi_cache)],
    ai: Annotated[AiAccess | None, Depends(optional_ai)],
    settings: Annotated[Settings, Depends(get_settings)],
    user: Annotated[User, Depends(current_user)],
) -> AiHintsOut:
    """Short AI budget tips for the day. Needs the caller's own key; without one (or on any AI
    problem) it returns no hints with `ai: false` and a `fallback_reason`, never an AI error."""
    day = await session.scalar(
        select(Day).where(Day.id == day_id, Day.trip_id == access.trip.id, Day.deleted_at.is_(None))
    )
    if day is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")
    stops = [p.name for _, p in await day_stops(session, day.id)]
    if not stops or ai is None:
        return await ai_hints(
            session,
            ai,
            settings,
            access.trip.travel_style,
            stops,
            HintsOut(anchor=None, options=[], links=[]),
            user.locale,
        )
    try:
        async with session.begin_nested():
            hints = await build_hints(session, source, cache, access.trip, day)
    except PoiError:
        hints = HintsOut(anchor=None, options=[], links=[])  # tips still work without places
    await session.commit()
    return await ai_hints(
        session, ai, settings, access.trip.travel_style, stops, hints, user.locale
    )


async def _provider_input(call: Awaitable[list[PoiResult]]) -> list[PoiResult]:
    """The adapter raises ValueError only for arguments it rejects (radius, coordinate, corridor).
    Map exactly those to 422; any other ValueError is a bug and surfaces as 500."""
    try:
        return await call
    except ValueError:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Invalid search") from None


async def _run(
    session: AsyncSession,
    source: PoiSource,
    cache: PoiCache,
    categories: list[PoiCategory],
    key: Hashable,
    search: Callable[[PoiSource, list[PoiCategory], int], Awaitable[list[PoiResult]]],
    cache_capped: bool = False,
) -> list[PoiOut]:
    try:
        pois = await find_pois(
            session,
            source,
            cache,
            categories,
            cache_key=key,
            search=search,
            cache_capped=cache_capped,
        )
    except PoiError as exc:
        raise _provider_failure(exc) from None
    await session.commit()
    return pois


@tolls_router.get("")
async def list_tolls(
    response: Response,
    user: Annotated[User, Depends(current_user)],
) -> list[TollCountryOut]:
    response.headers["Cache-Control"] = _TOLLS_CACHE_CONTROL
    return [
        TollCountryOut(
            country_code=code,
            toll_type=info.toll_type,
            info_url=info.info_url,
            foreign_only=info.foreign_only,
        )
        for code, info in sorted(COUNTRY_TOLLS.items())
    ]


@low_emission_router.get("/stickers")
async def list_stickers(
    response: Response,
    user: Annotated[User, Depends(current_user)],
) -> list[StickerOut]:
    response.headers["Cache-Control"] = _TOLLS_CACHE_CONTROL
    return [
        StickerOut(
            country_code=code,
            sticker=info.sticker,
            requirement=info.requirement,
            info_url=info.info_url,
            as_of=info.as_of,
        )
        for code, info in sorted(COUNTRY_STICKERS.items())
    ]


@trip_router.post("/{trip_id}/days/{day_id}/opening-hours-fill")
async def fill_day_opening_hours(
    request: Request,
    user: Annotated[User, Depends(current_user)],
    settings: Annotated[Settings, Depends(get_settings)],
    day_id: uuid.UUID,
    access: Annotated[TripAccess, Depends(require_trip_role("editor"))],
    session: Annotated[AsyncSession, Depends(get_session)],
    source: Annotated[OverpassClient, Depends(get_poi_source)],
) -> HoursFillOut:
    """Look up OpenStreetMap opening hours for the day's stop places that have none (editor or
    higher). Ids come from the path only; places checked in the last 30 days are not asked again.
    At most `REQUEST_MAX_CALLS` Overpass calls per request, counted against the job's daily cap;
    the read transaction is released before the lookups. A provider rate limit or failure
    returns what was filled so far (nothing written for the failed call)."""
    day = await session.scalar(
        select(Day.id).where(
            Day.id == day_id, Day.trip_id == access.trip.id, Day.deleted_at.is_(None)
        )
    )
    if day is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")
    state = request.app.state
    if not hasattr(state, "hours_fill_limiter"):
        state.hours_fill_limiter = RateLimiter(settings.hours_fill_rate_limit, _RATE_WINDOW_SECONDS)
    if not state.hours_fill_limiter.allow(str(user.id)):
        raise CodedHTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "rate_limited",
            "Too many opening-hours lookups, try again later",
            {"Retry-After": str(_RATE_WINDOW_SECONDS)},
        )
    place_ids = list(
        await session.scalars(
            select(Stop.place_id).where(Stop.day_id == day_id, Stop.deleted_at.is_(None))
        )
    )
    result = await fill_places(
        session,
        source,
        place_ids,
        datetime.now(UTC),
        cap=shared_cap("opening-hours-fill", settings.opening_hours_daily_cap),
        max_calls=REQUEST_MAX_CALLS,
        release=True,
    )
    await session.commit()
    return HoursFillOut(filled=result.filled)
