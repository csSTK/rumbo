"""Budget hints for one day: cheap accommodation near the night's place and static deep links.

Links only point at a fixed allowlist of hosts, carry no affiliate parameters and are built
with proper encoding; nothing is scraped or booked."""

import uuid
from datetime import date, timedelta
from urllib.parse import quote, urlsplit

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.pois import LonLat, PoiCategory, PoiResult, PoiSource
from rumbo.pois.schemas import HintAnchorOut, HintLinkOut, HintsOut
from rumbo.pois.service import PoiCache, find_pois, sort_by_distance
from rumbo.trips.models import Day, Place, Stop, Trip

HOSTELWORLD = "www.hostelworld.com"
ROME2RIO = "www.rome2rio.com"
FLIXBUS = "shop.flixbus.com"
ALLOWED_HOSTS = frozenset({HOSTELWORLD, ROME2RIO, FLIXBUS})

HINT_CATEGORIES = [PoiCategory.HOSTEL, PoiCategory.GUEST_HOUSE, PoiCategory.CAMPSITE]
# Camper trips also see overnight parking (caravan sites); campsite is camp_site only.
CAMPER_HINT_CATEGORIES = [*HINT_CATEGORIES, PoiCategory.OVERNIGHT_PARKING]
HINT_RADIUS_M = 5000
HINT_LIMIT = 10


def _checked(url: str) -> str:
    parts = urlsplit(url)
    if parts.scheme != "https" or parts.hostname not in ALLOWED_HOSTS:
        raise ValueError("link host is not allowed")
    return url


# Deep-link formats, checked 2026-11-18 (rumbo-11y.55): neither could be verified. Both sites
# block automated fetches (Hostelworld /pwa/s?q=...&from=...&to=... returned 404, the FlixBus
# shop returned a timeout page) and there is no official documentation; third-party scraper docs
# say FlixBus departureCity/arrivalCity take city UUIDs (names do not prefill) and describe
# Hostelworld /pwa/s?q&from&to&guests only unofficially. So Hostelworld and FlixBus link to
# their plain pages without place or dates, rather than a link that may silently break.
# Rome2Rio /map/<origin>/<destination> is a documented, stable format and stays prefilled.
# Re-check in a real browser before adding parameters back.
# The place and date arguments stay in the signatures for that follow-up.


def accommodation_links(
    place_name: str, check_in: date | None, check_out: date | None
) -> list[HintLinkOut]:
    url = _checked(f"https://{HOSTELWORLD}/")
    return [HintLinkOut(kind="accommodation", provider="hostelworld", label="Hostelworld", url=url)]


def transport_links(origin: str, destination: str, day: date | None) -> list[HintLinkOut]:
    r2r = _checked(f"https://{ROME2RIO}/map/{quote(origin, safe='')}/{quote(destination, safe='')}")
    flix = _checked(f"https://{FLIXBUS}/search")
    return [
        HintLinkOut(kind="transport", provider="rome2rio", label="Rome2Rio", url=r2r),
        HintLinkOut(kind="transport", provider="flixbus", label="FlixBus", url=flix),
    ]


async def day_stops(session: AsyncSession, day_id: uuid.UUID) -> list[tuple[Stop, Place]]:
    rows = await session.execute(
        select(Stop, Place)
        .join(Place, Place.id == Stop.place_id)
        .where(Stop.day_id == day_id, Stop.deleted_at.is_(None))
        .order_by(Stop.position)
    )
    return [(s, p) for s, p in rows.all()]


def hint_categories(trip: Trip) -> list[PoiCategory]:
    camper_road_trip = trip.travel_style == "road_trip" and trip.vehicle_profile == "camper"
    return CAMPER_HINT_CATEGORIES if camper_road_trip else HINT_CATEGORIES


async def build_hints(
    session: AsyncSession,
    source: PoiSource,
    cache: PoiCache,
    trip: Trip,
    day: Day,
) -> HintsOut:
    """Raises `PoiError` (nothing written) when the provider fails."""
    stops = await day_stops(session, day.id)
    if not stops:
        return HintsOut(anchor=None, options=[], links=[])
    anchor_stop, anchor = next(
        ((s, p) for s, p in stops if s.id == day.overnight_stop_id), stops[-1]
    )
    lon, lat = anchor.location
    # Round to ~1 km so the cache entries are shared with /places/nearby.
    point: LonLat = (round(lon, 2), round(lat, 2))

    async def search(src: PoiSource, cats: list[PoiCategory], limit: int) -> list[PoiResult]:
        return await src.search_around(point, HINT_RADIUS_M, cats, limit)

    found = await find_pois(
        session,
        source,
        cache,
        hint_categories(trip),
        cache_key=("around", point, HINT_RADIUS_M),
        search=search,
        named_only=True,
    )
    # Nearest to the anchor first, so the cap keeps the places a traveller would walk to.
    options = sort_by_distance(found, (lon, lat))[:HINT_LIMIT]

    day_date = trip.start_date + timedelta(days=day.position) if trip.start_date else None
    links = accommodation_links(
        anchor.name, day_date, day_date + timedelta(days=1) if day_date else None
    )
    # Next later day with stops (empty days are skipped); none means no transport link.
    next_day = await session.scalar(
        select(Day)
        .where(
            Day.trip_id == trip.id,
            Day.position > day.position,
            Day.deleted_at.is_(None),
            select(Stop.id).where(Stop.day_id == Day.id, Stop.deleted_at.is_(None)).exists(),
        )
        .order_by(Day.position)
        .limit(1)
    )
    if next_day is not None:
        next_stops = await day_stops(session, next_day.id)
        next_date = (
            day_date + timedelta(days=next_day.position - day.position) if day_date else None
        )
        links += transport_links(anchor.name, next_stops[0][1].name, next_date)
    return HintsOut(
        anchor=HintAnchorOut(name=anchor.name, longitude=lon, latitude=lat),
        options=options,
        links=links,
    )
