"""Rainy-day indoor ideas for one day: indoor places and cafes around the day's anchor, open on
the day's date. Reads stored holidays only (never fetched here); nothing is written except the
shared places cache."""

from datetime import date

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.geo import haversine_m
from rumbo.holidays.service import day_date
from rumbo.integrations.pois import INDOOR_CATEGORIES, LonLat, PoiCategory, PoiResult, PoiSource
from rumbo.planner.opening_hours import opening_state
from rumbo.planner.service import holiday_flags
from rumbo.pois.hints import day_stops
from rumbo.pois.schemas import HintAnchorOut, IndoorIdeaOut, IndoorIdeasOut, PlaceOut
from rumbo.pois.service import (
    PoiCache,
    _to_geocoded,
    find_pois,
    to_out,
    upsert_places,
)
from rumbo.trips.models import Day, Lodging, Place, Stay, Trip

MAX_IDEAS = 6
CITY_RADIUS_M = 5000
WIDE_RADIUS_M = 15000
INDOOR_LIMIT = 100


def radius_for(trip: Trip) -> int:
    return CITY_RADIUS_M if trip.travel_style == "city_trip" else WIDE_RADIUS_M


async def day_anchor(session: AsyncSession, day: Day) -> Place | None:
    """The day's lodging place, else its stay place, else its last stop's place."""
    if day.lodging_id is not None:
        place = await session.scalar(
            select(Place)
            .join(Lodging, Lodging.place_id == Place.id)
            .where(Lodging.id == day.lodging_id, Lodging.deleted_at.is_(None))
        )
        if place is not None:
            return place
    if day.stay_id is not None:
        place = await session.scalar(
            select(Place)
            .join(Stay, Stay.place_id == Place.id)
            .where(Stay.id == day.stay_id, Stay.deleted_at.is_(None))
        )
        if place is not None:
            return place
    stops = await day_stops(session, day.id)
    return stops[-1][1] if stops else None


def open_state(hours: str | None, when: date | None, holiday: bool) -> str:
    """'open' (open at some point of the date), 'unknown' (no or unreadable hours, undated trip,
    unclear state) or 'closed'. On a holiday the PH selectors become that date's weekday."""
    if not hours or when is None:
        return "unknown"
    return opening_state(hours, when, holiday)


async def build_indoor_ideas(
    session: AsyncSession, source: PoiSource, cache: PoiCache, trip: Trip, day: Day
) -> IndoorIdeasOut:
    """Raises `PoiError` (nothing written) when the provider fails."""
    radius = radius_for(trip)
    anchor = await day_anchor(session, day)
    if anchor is None:
        return IndoorIdeasOut(anchor=None, radius_m=radius, ideas=[])
    lon, lat = anchor.location
    # Round to ~1 km so repeats share cache entries; distances use the exact anchor.
    point: LonLat = (round(lon, 2), round(lat, 2))

    when = day_date(trip, day)
    holiday = bool((await holiday_flags(session, trip, [day])).get(day.id)) if when else False

    def distance(r_lon: float, r_lat: float) -> int:
        return round(haversine_m((lon, lat), (r_lon, r_lat)))

    key = ("indoor", point, radius)
    found = cache.get(key)
    if found is None:
        answer = await source.search_indoor(point, radius, INDOOR_LIMIT)
        found = [r for r in answer if r.name and r.category in INDOOR_CATEGORIES]
        if not getattr(answer, "truncated", False) and len(answer) < INDOOR_LIMIT:
            cache.set(key, found)

    scored: list[tuple[str, int, PoiResult]] = []
    for r in {r.osm_id: r for r in found}.values():
        dist = distance(r.longitude, r.latitude)
        state = open_state(r.opening_hours, when, holiday)
        if dist <= radius and state != "closed":
            scored.append((state, dist, r))
    scored.sort(key=lambda s: (s[0] != "open", s[1]))
    picked = scored[:MAX_IDEAS]
    prepared = [(s, g) for s in picked if (g := _to_geocoded(s[2])) is not None]
    places = await upsert_places(session, [g for _, g in prepared])
    ideas = [
        IndoorIdeaOut(
            place=to_out(place),
            category=r.category.value,
            distance_m=dist,
            open_today="open" if state == "open" else "unknown",
            opening_hours=place.opening_hours,
        )
        for ((state, dist, r), _), place in zip(prepared, places, strict=True)
    ]

    if len(ideas) < MAX_IDEAS:
        ideas += await _cafes(
            session, source, cache, point, radius, when, holiday, (lon, lat), MAX_IDEAS - len(ideas)
        )
    return IndoorIdeasOut(
        anchor=HintAnchorOut(name=anchor.name, longitude=lon, latitude=lat),
        radius_m=radius,
        ideas=ideas,
    )


async def _cafes(
    session: AsyncSession,
    source: PoiSource,
    cache: PoiCache,
    point: LonLat,
    radius: int,
    when: date | None,
    holiday: bool,
    exact: LonLat,
    room: int,
) -> list[IndoorIdeaOut]:
    async def search(src: PoiSource, cats: list[PoiCategory], limit: int) -> list[PoiResult]:
        return await src.search_around(point, radius, cats, limit)

    cafes = await find_pois(
        session,
        source,
        cache,
        [PoiCategory.CAFE],
        cache_key=("around", point, radius),
        search=search,
        named_only=True,
    )
    scored: list[tuple[str, int, IndoorIdeaOut]] = []
    for c in cafes:
        dist = round(haversine_m(exact, (c.longitude, c.latitude)))
        state = open_state(c.opening_hours, when, holiday)
        if dist > radius or state == "closed":
            continue
        scored.append(
            (
                state,
                dist,
                IndoorIdeaOut(
                    place=PlaceOut(**c.model_dump(include=set(PlaceOut.model_fields))),
                    category=PoiCategory.CAFE.value,
                    distance_m=dist,
                    open_today="open" if state == "open" else "unknown",
                    opening_hours=c.opening_hours,
                ),
            )
        )
    scored.sort(key=lambda s: (s[0] != "open", s[1]))
    return [s[2] for s in scored[:room]]
