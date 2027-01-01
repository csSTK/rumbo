"""Read tools: thin adapters over the trip, itinerary, legs, places and planner services.

Every tool works on `ctx.trip` only. Ids from the model are looked up inside that trip's live
days and stops, so an id of another trip is simply "not found".
"""

import math
import uuid
from collections.abc import Sequence
from datetime import date, timedelta
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field
from pydantic.types import StringConstraints
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant.tools.base import Output, Tool, ToolContext, ToolError, compact
from rumbo.common.geo import haversine_m
from rumbo.integrations.country import known_country as resolve_country
from rumbo.integrations.geocoding import GeocodedPlace, GeocodingError
from rumbo.integrations.geocoding.base import BBox, valid_bbox
from rumbo.integrations.pois import (
    LonLat,
    PoiCategory,
    PoiDailyLimitError,
    PoiError,
    PoiRateLimitedError,
    PoiResult,
    PoiSource,
)
from rumbo.integrations.pois.overpass import MAX_RADIUS_M
from rumbo.planner import service as planner
from rumbo.planner.draft import known_country
from rumbo.planner.price_level import price_tier
from rumbo.pois import service as pois
from rumbo.pois.accommodation import (
    AccommodationRateLimitedError,
    AccommodationUnavailableError,
)
from rumbo.pois.accommodation import (
    search_accommodation as search_lodging,
)
from rumbo.pois.place_names import category_label, place_name
from rumbo.trips import itinerary_service, legs, lodgings_service, stays_service
from rumbo.trips.itinerary_schemas import DayOut, StopOut
from rumbo.trips.models import Place, Trip

MAX_RESULTS = 8

# The place search area, mirroring the frontend's `searchArea` (rumbo-11y.316): a box whose longer
# side is under MIN_CITY_KM is a neighbourhood, not a city, and would hide the city's sights.
MIN_CITY_KM = 10
MIN_AREA_HALF_KM = 10
KM_PER_DEG = 111.32

NEARBY_RADIUS_KM = 2.0
MAX_NEARBY_RADIUS_KM = 10.0
# The anchor is rounded to 2 decimals for the shared cache, which moves it by at most about 790 m.
NEARBY_ROUNDING_OFFSET_M = 800
# The categories a point search can answer (the other indoor ones only come from search_indoor).
NearbyCategory = Literal[
    PoiCategory.CAFE,
    PoiCategory.FOOD,
    PoiCategory.BAR,
    PoiCategory.SIGHT,
    PoiCategory.MUSEUM,
    PoiCategory.PARK,
    PoiCategory.HOSTEL,
    PoiCategory.HOTEL,
    PoiCategory.GUEST_HOUSE,
    PoiCategory.CAMPSITE,
    PoiCategory.OVERNIGHT_PARKING,
    PoiCategory.DUMP_STATION,
    PoiCategory.FUEL,
    PoiCategory.CHARGING,
]
# Often unnamed in OSM and still useful: listed under their generic name.
_UNNAMED_OK = frozenset(
    {
        PoiCategory.CAMPSITE,
        PoiCategory.OVERNIGHT_PARKING,
        PoiCategory.DUMP_STATION,
        PoiCategory.FUEL,
        PoiCategory.CHARGING,
    }
)


class Args(BaseModel):
    model_config = ConfigDict(extra="forbid")


class NoArgs(Args):
    pass


class DayArgs(Args):
    day_id: uuid.UUID


class LegArgs(Args):
    from_stop_id: uuid.UUID
    to_stop_id: uuid.UUID


class Near(Args):
    longitude: Annotated[float, Field(ge=-180, le=180, allow_inf_nan=False)]
    latitude: Annotated[float, Field(ge=-90, le=90, allow_inf_nan=False)]


class SearchArgs(Args):
    query: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
    near: Near | None = Field(
        default=None, description="Bias results towards this point (longitude, latitude)."
    )
    near_stop_id: uuid.UUID | None = Field(
        default=None, description="Bias results towards this stop of the trip."
    )
    stay_id: uuid.UUID | None = Field(
        default=None, description="Search in the city of this stay (id from get_trip)."
    )
    wide: bool = Field(
        default=False,
        description="Search without the area limit, for deliberately far places: a city for a "
        "new stay, an airport, a day trip.",
    )


class NearbyArgs(Args):
    category: NearbyCategory = Field(description="The type of place to look for.")
    near_stop_id: uuid.UUID | None = Field(
        default=None, description="Search around this stop of the trip."
    )
    stay_id: uuid.UUID | None = Field(
        default=None, description="Search around this stay's city (id from get_trip)."
    )
    radius_km: float = Field(
        default=NEARBY_RADIUS_KM, ge=0.2, le=MAX_NEARBY_RADIUS_KM, allow_inf_nan=False
    )


class AccommodationArgs(Args):
    query: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)
    ] = Field(description="Name of a hotel, hostel or campsite, or an address.")
    near: Near | None = Field(
        default=None, description="Search around this point (longitude, latitude)."
    )
    stay_id: uuid.UUID | None = Field(
        default=None, description="Search around this stay of the trip (id from get_trip)."
    )


async def _days(ctx: ToolContext) -> list[DayOut]:
    return await itinerary_service.list_days(ctx.db, ctx.trip.id)


def _country_item(code: str | None, lon: float, lat: float) -> dict[str, str]:
    """{"country": ISO code} for a known country, {} otherwise (no 'ZZ' or empty code)."""
    country = resolve_country(code, (lon, lat))
    return {"country": country} if country else {}


def _stop_json(stop: StopOut, on: date | None, lang: str | None = None) -> dict[str, Any]:
    """One stop; `on` is the date of its day (None for an undated trip)."""
    out = {
        "id": stop.id,
        "position": stop.position,
        "kind": stop.kind,
        "place": {
            "id": stop.place.id,
            "name": place_name(stop.place, lang),
            **_country_item(stop.place.country_code, stop.place.longitude, stop.place.latitude),
            "longitude": stop.place.longitude,
            "latitude": stop.place.latitude,
        },
        "arrival": stop.planned_arrival.strftime("%H:%M") if stop.planned_arrival else None,
        "departure": stop.planned_departure.strftime("%H:%M") if stop.planned_departure else None,
        "duration_minutes": stop.duration_minutes,
        "notes": stop.notes,
    }
    if on is not None and stop.hours_confirmed_for == on:
        out["confirmed_open"] = True
    return out


def _day_date(trip: Trip, position: int) -> date | None:
    return trip.start_date + timedelta(days=position) if trip.start_date else None


async def stays_overview(
    db: AsyncSession, trip_id: uuid.UUID, days: list[DayOut], lang: str | None = None
) -> list[dict[str, Any]]:
    """The trip's live stays in order: id, place name, nights and the numbers of its days."""
    stays = await stays_service.list_stays(db, trip_id)
    rows = (
        (await db.execute(select(Place).where(Place.id.in_([s.place_id for s in stays]))))
        .scalars()
        .all()
    )
    names = {p.id: place_name(p, lang) for p in rows}
    zones = {p.id: p.timezone for p in rows}
    tiers = {p.id: price_tier(known_country(p)) for p in rows}
    out: list[dict[str, Any]] = []
    for s in stays:
        item: dict[str, Any] = {
            "id": s.id,
            "place": names.get(s.place_id),
            "timezone": zones.get(s.place_id),
            "nights": s.nights,
            "day_numbers": [d.position + 1 for d in days if d.stay_id == s.id],
        }
        if (tier := tiers.get(s.place_id)) is not None:  # closed int 1..4, omitted when unknown
            item["price_tier"] = tier
        out.append(item)
    return out


async def lodgings_overview(
    db: AsyncSession,
    trip_id: uuid.UUID,
    days: list[DayOut],
    id_days: list[DayOut] | None = None,
    lang: str | None = None,
) -> list[dict[str, Any]]:
    """The trip's live lodgings: id, place and the numbers of the days they cover. `id_days`
    limits the listed `day_ids` to those days (a get_trip page); None lists all."""
    number = {d.id: d.position + 1 for d in days}
    listed = None if id_days is None else {d.id for d in id_days}
    return [
        {
            "id": x.id,
            "place_id": x.place_id,
            "place": place_name(x.place, lang),
            "day_numbers": [number[i] for i in x.day_ids if i in number],
            "day_ids": [i for i in x.day_ids if listed is None or i in listed],
            "notes": x.notes,
        }
        for x in await lodgings_service.list_lodgings(db, trip_id)
    ]


def _transport_json(t: Any) -> dict[str, Any]:
    """One transport row of a day: kind, number, from/to names, local times, overnight flag.
    No booking codes, prices, notes or attachments."""
    return {
        "kind": t.kind,
        "number": t.number,
        "from": t.from_name,
        "to": t.to_name,
        "departs": t.departure.isoformat(timespec="minutes"),
        "arrives": t.arrival.isoformat(timespec="minutes"),
        "overnight": t.covers_night,
    }


async def _day_transport(ctx: ToolContext, position: int) -> list[dict[str, Any]]:
    windows = await planner.day_transport(ctx.db, ctx.trip)
    return [_transport_json(t) for t in windows.get(position, [])]


async def _origin(ctx: ToolContext) -> tuple[str | None, str | None]:
    """Name and time zone of the trip origin (transport endpoint 'origin')."""
    if ctx.trip.origin_place_id is None:
        return None, None
    row = (
        await ctx.db.execute(
            select(Place).where(Place.id == ctx.trip.origin_place_id, Place.deleted_at.is_(None))
        )
    ).first()
    return (place_name(row[0], ctx.locale), row[0].timezone) if row else (None, None)


# get_trip stays well inside the chat's tool-result cap: days are paged by size.
GET_TRIP_BUDGET_CHARS = 22_000


class TripArgs(Args):
    from_day: int = Field(
        default=1,
        ge=1,
        description="Number of the first day to list (1 = Day 1). Use the value of "
        "more_days_from to read the next page of a long trip.",
    )


async def get_trip(ctx: ToolContext, args: TripArgs) -> Output:
    trip = ctx.trip
    days = await _days(ctx)
    origin_name, origin_zone = await _origin(ctx)
    if days and args.from_day > len(days):
        raise ToolError(
            f"from_day {args.from_day} is past the last day: this trip has {len(days)} days "
            f"(the last is Day {len(days)})."
        )
    stays = await stays_overview(ctx.db, trip.id, days, ctx.locale)
    rest = [d for d in days if d.position + 1 >= args.from_day]

    async def build(count: int) -> dict[str, Any]:
        page = rest[:count]
        numbers = {d.position + 1 for d in page}

        def on_page(item: dict[str, Any]) -> bool:  # without days: always listed
            return not item["day_numbers"] or any(n in numbers for n in item["day_numbers"])

        data: dict[str, Any] = {
            "title": trip.title,
            "start_date": trip.start_date,
            "end_date": trip.end_date,
            "travel_style": trip.travel_style,
            "vehicle_profile": trip.vehicle_profile,
            "max_drive_minutes_per_day": trip.max_drive_minutes_per_day,
            "ev_range_km": trip.ev_range_km,
            # The daily budget is per person, not for the whole group.
            "daily_budget_per_person_minor": trip.daily_budget_minor,
            "daily_budget_per_person_currency": trip.daily_budget_currency,
            "your_role": ctx.role,
            "origin": origin_name,
            "origin_timezone": origin_zone,
            "stays": [x for x in stays if on_page(x)],
            "lodgings": [
                x
                for x in await lodgings_overview(ctx.db, trip.id, days, page, ctx.locale)
                if on_page(x)
            ],
            "days_total": len(days),
            "days": [
                {
                    "id": d.id,
                    "number": d.position + 1,
                    "date": trip.start_date + timedelta(days=d.position)
                    if trip.start_date
                    else None,
                    "title": d.title,
                    "lodging_id": d.lodging_id,
                    "stop_count": len(d.stops),
                    "stops": [place_name(s.place, ctx.locale) for s in d.stops],
                }
                for d in page
            ],
        }
        if len(page) < len(rest):
            data["more_days_from"] = rest[len(page)].position + 1
            data["note"] = (
                f"Days {page[0].position + 1}-{page[-1].position + 1} of {len(days)} are listed; "
                "call get_trip with from_day = more_days_from for the rest."
                if page
                else "The stays and lodgings alone fill this result; use get_day."
            )
        return data

    count = len(rest)
    data = await build(count)
    while count > 1 and (size := len(compact(data))) > GET_TRIP_BUDGET_CHARS:
        count = max(1, min(count - 1, int(count * GET_TRIP_BUDGET_CHARS / size * 0.95)))
        data = await build(count)
    return Output(data)


async def get_day(ctx: ToolContext, args: DayArgs) -> Output:
    for d in await _days(ctx):
        if d.id == args.day_id:
            return Output(
                {
                    "id": d.id,
                    "number": d.position + 1,
                    "date": ctx.trip.start_date + timedelta(days=d.position)
                    if ctx.trip.start_date
                    else None,
                    "title": d.title,
                    "notes": d.notes,
                    "overnight_stop_id": d.overnight_stop_id,
                    "lodging_id": d.lodging_id,
                    "stops": [
                        _stop_json(s, _day_date(ctx.trip, d.position), ctx.locale) for s in d.stops
                    ],
                    "transport": await _day_transport(ctx, d.position),
                }
            )
    raise ToolError("Day not found in this trip.")


def _lng_scale(lat: float) -> float:
    return max(math.cos(math.radians(lat)), 0.01)


def _wrap_lng(lng: float) -> float:
    return (lng + 180) % 360 - 180


def _in_box(box: BBox, lon: float, lat: float) -> bool:
    """A box with west > east crosses the antimeridian."""
    west, south, east, north = box
    if not south <= lat <= north:
        return False
    return west <= lon <= east if west <= east else lon >= west or lon <= east


def _city_sized(box: BBox) -> bool:
    return max(pois.bbox_span_km(box)) >= MIN_CITY_KM


def _search_area(point: tuple[float, float], places: Sequence[Place]) -> BBox:
    """The stored box of the first place that is city-sized and contains the point, else a square
    around the point."""
    lon, lat = point
    for place in places:
        box = valid_bbox(place.bbox, allow_crossing=True)
        if box is not None and _city_sized(box) and _in_box(box, lon, lat):
            return box
    dlat = MIN_AREA_HALF_KM / KM_PER_DEG
    dlon = dlat / _lng_scale(lat)
    return (
        _wrap_lng(lon - dlon),
        max(lat - dlat, -90),
        _wrap_lng(lon + dlon),
        min(lat + dlat, 90),
    )


async def _search_anchor(
    ctx: ToolContext, args: SearchArgs | NearbyArgs
) -> tuple[tuple[float, float] | None, BBox | None]:
    """(bias point, area to search in). Order: near / near_stop_id, stay_id, the open stop or
    day, the first stay, the destination; else the first stop as a bias without an area."""
    near = args.near if isinstance(args, SearchArgs) else None
    if sum(x is not None for x in (near, args.near_stop_id, args.stay_id)) > 1:
        raise ToolError("Give only one of near, near_stop_id and stay_id.")
    days = await _days(ctx)
    stays = await stays_service.list_stays(ctx.db, ctx.trip.id)
    destination_id = ctx.trip.destination_place_id
    ids = [s.place_id for s in stays] + ([destination_id] if destination_id else [])
    rows = await ctx.db.scalars(select(Place).where(Place.id.in_(ids), Place.deleted_at.is_(None)))
    places = {p.id: p for p in rows}
    stay_places = {s.id: places[s.place_id] for s in stays if s.place_id in places}
    destination = places.get(destination_id) if destination_id else None
    boxes = [*stay_places.values(), *([destination] if destination else [])]

    stops = {s.id: s for d in days for s in d.stops}
    point: tuple[float, float] | None = None
    anchor: Place | None = None
    if near is not None:
        point = (near.longitude, near.latitude)
    elif args.near_stop_id is not None:
        stop = stops.get(args.near_stop_id)
        if stop is None:
            raise ToolError("Stop not found in this trip.")
        point = (stop.place.longitude, stop.place.latitude)
    elif args.stay_id is not None:
        if args.stay_id not in {s.id for s in stays}:
            raise ToolError("Stay not found in this trip.")
        anchor = stay_places.get(args.stay_id)
        if anchor is None:
            raise ToolError("This stay has no place to search around.")
    else:
        stop = stops.get(ctx.view_stop_id) if ctx.view_stop_id else None
        day = next((d for d in days if d.id == ctx.view_day_id), None)
        if stop is None and day is not None:
            anchor = stay_places.get(day.stay_id) if day.stay_id else None
            if anchor is None and day.stops:
                stop = day.stops[0]
        if stop is not None:
            point = (stop.place.longitude, stop.place.latitude)
        elif anchor is None:
            anchor = next(iter(stay_places.values()), destination)

    if anchor is not None:
        point = (anchor.location[0], anchor.location[1])
        boxes = [anchor, *([destination] if destination else [])]
    if point is None:
        first = next(iter(stops.values()), None)
        return ((first.place.longitude, first.place.latitude) if first else None), None
    return point, _search_area(point, boxes)


async def search_places(ctx: ToolContext, args: SearchArgs) -> Output:
    bias, area = await _search_anchor(ctx, args)

    async def search(bbox: BBox | None) -> list[GeocodedPlace]:
        try:
            found = await ctx.geocoder.search(args.query, bias, bbox, lang=ctx.locale[:2])
        except GeocodingError:
            raise ToolError("Place search is unavailable right now.") from None
        return pois.rank_search_results(found)

    def inside(longitude: float, latitude: float) -> bool:
        return area is None or _in_box(area, longitude, latitude)

    found: list[GeocodedPlace] = []
    if area is not None and not args.wide:
        # The provider only favours the box, so filter here too.
        found = [g for g in await search(area) if inside(g.longitude, g.latitude)]
    if not found:
        found = await search(None)
    places = await pois.upsert_places(ctx.db, found[:MAX_RESULTS], ctx.locale)
    ctx.known_place_ids.update(p.id for p in places)
    items: list[dict[str, Any]] = []
    for o in (pois.to_out(p, ctx.locale) for p in places):
        item: dict[str, Any] = {
            "place_id": o.id,
            "name": o.name or category_label(o.category, ctx.locale),
            "address": o.address,
            **_country_item(o.country_code, o.longitude, o.latitude),
            "category": o.category,
            "longitude": o.longitude,
            "latitude": o.latitude,
        }
        if bias is not None and not inside(o.longitude, o.latitude):
            item["outside_area"] = True
            item["distance_km"] = round(haversine_m(bias, (o.longitude, o.latitude)) / 1000, 1)
        items.append(item)
    return Output({"places": items})


async def search_nearby(ctx: ToolContext, args: NearbyArgs) -> Output:
    if ctx.poi_search is None:
        raise ToolError("Nearby search is unavailable right now.")
    anchor, _ = await _search_anchor(ctx, args)
    if anchor is None:
        raise ToolError("The trip has no place to search around yet: give near_stop_id or stay_id.")
    # Rounded like GET /places/nearby (about 1 km), so both share cache entries.
    point: LonLat = (round(anchor[0], 2), round(anchor[1], 2))
    radius_m = round(args.radius_km * 1000)
    # Wide enough around the rounded point to cover the requested circle around the anchor.
    provider_radius_m = min(radius_m + NEARBY_ROUNDING_OFFSET_M, MAX_RADIUS_M)
    category = args.category

    async def search(src: PoiSource, cats: list[PoiCategory], limit: int) -> list[PoiResult]:
        return await src.search_around(point, provider_radius_m, cats, limit)

    try:
        found = await pois.find_pois(
            ctx.db,
            ctx.poi_search.source(),
            ctx.poi_search.cache,
            [category],
            cache_key=("around", point, provider_radius_m),
            search=search,
            cache_capped=True,
            named_only=category not in _UNNAMED_OK,
        )
    except PoiDailyLimitError:
        raise ToolError("The daily place-search limit of this server is reached.") from None
    except PoiRateLimitedError:
        raise ToolError("The place provider is busy, try again shortly.") from None
    except PoiError:
        raise ToolError("Nearby search is unavailable right now.") from None
    ranked = sorted(
        ((haversine_m(anchor, (p.longitude, p.latitude)), p) for p in found), key=lambda x: x[0]
    )
    hits = [(d, p) for d, p in ranked if d <= radius_m][:MAX_RESULTS]
    ctx.known_place_ids.update(p.id for _, p in hits)
    return Output(
        {
            "places": [
                {
                    "place_id": p.id,
                    "name": p.name or category_label(p.category, ctx.locale),
                    "category": p.category,
                    "distance_m": round(d),
                    "opening_hours": p.opening_hours,
                }
                for d, p in hits
            ]
        }
    )


async def _lodging_anchor(ctx: ToolContext, args: AccommodationArgs) -> tuple[float, float]:
    if args.near is not None and args.stay_id is not None:
        raise ToolError("Give either near or stay_id, not both.")
    if args.near is not None:
        return (args.near.longitude, args.near.latitude)
    place_id = None
    if args.stay_id is not None:
        stay = next(
            (
                s
                for s in await stays_service.list_stays(ctx.db, ctx.trip.id)
                if s.id == args.stay_id
            ),
            None,
        )
        if stay is None:
            raise ToolError("Stay not found in this trip.")
        place_id = stay.place_id
    else:
        stops = [s for d in await _days(ctx) for s in d.stops]
        if stops:
            return (stops[0].place.longitude, stops[0].place.latitude)
        place_id = ctx.trip.destination_place_id
    place = await ctx.db.get(Place, place_id) if place_id is not None else None
    if place is None or place.deleted_at is not None:
        raise ToolError("Give near (longitude, latitude) or a stay_id to search around.")
    return (place.location[0], place.location[1])


async def search_accommodation(ctx: ToolContext, args: AccommodationArgs) -> Output:
    if ctx.lodging_search is None:
        raise ToolError("Lodging search is unavailable right now.")
    near = await _lodging_anchor(ctx, args)
    try:
        found = await search_lodging(
            ctx.db,
            query=args.query,
            near=near,
            bbox=None,
            lang=ctx.locale[:2],
            photon=ctx.lodging_search.photon,
            overpass=ctx.lodging_search.overpass,
            geocoder=ctx.geocoder,
            cache=ctx.lodging_search.cache,
        )
    except AccommodationRateLimitedError:
        raise ToolError("The lodging provider is busy, try again shortly.") from None
    except AccommodationUnavailableError:
        raise ToolError("Lodging search is unavailable right now.") from None
    found = found[:MAX_RESULTS]
    ctx.known_place_ids.update(p.id for p in found)
    return Output(
        {
            "places": [
                {
                    "place_id": o.id,
                    "name": o.name or category_label(o.category, ctx.locale),
                    "kind": o.kind,
                    "address": o.address,
                    **_country_item(o.country_code, o.longitude, o.latitude),
                    "longitude": o.longitude,
                    "latitude": o.latitude,
                }
                for o in found
            ]
        }
    )


async def get_route_leg(ctx: ToolContext, args: LegArgs) -> Output:
    stop_ids = {s.id for d in await _days(ctx) for s in d.stops}
    if args.from_stop_id not in stop_ids or args.to_stop_id not in stop_ids:
        raise ToolError("Stop not found in this trip.")
    for leg in await legs.list_legs(ctx.db, ctx.trip):
        if leg.from_stop_id == args.from_stop_id and leg.to_stop_id == args.to_stop_id:
            return Output(
                {
                    "status": leg.status,
                    "mode": leg.mode,
                    "distance_km": round(leg.distance_m / 1000, 1)
                    if leg.distance_m is not None
                    else None,
                    "duration_min": round(leg.duration_s / 60)
                    if leg.duration_s is not None
                    else None,
                    "toll_countries": leg.toll_countries or None,
                    "unpaved_m": leg.unpaved_m,
                    "has_ferry": leg.has_ferry,
                }
            )
    raise ToolError("These stops are not consecutive in the itinerary, so there is no leg.")


async def run_feasibility(ctx: ToolContext, _args: NoArgs) -> Output:
    issues = await planner.check_trip(ctx.db, ctx.trip)
    return Output(
        {
            "issues": [
                {
                    "severity": i.severity,
                    "code": i.code,
                    "message": i.message,
                    "day_id": i.day_id,
                    "stop_id": i.stop_id,
                }
                for i in issues
            ]
        }
    )


READ_TOOLS = [
    Tool(
        "get_trip",
        "Summary of the current trip: settings, role and the list of days with their ids and "
        "stops, with the stays and lodgings of those days. A long trip is "
        "paged: if more_days_from is set, call again with "
        "from_day = more_days_from to reach the later days.",
        TripArgs,
        get_trip,
        "viewer",
    ),
    Tool(
        "get_day",
        "Details of one day of the current trip: title, notes and its stops in order.",
        DayArgs,
        get_day,
        "viewer",
    ),
    Tool(
        "search_places",
        "Search places (sights, towns, addresses) by name only, not by type (for a type such "
        "as cafes or museums use search_nearby), inside one area of the trip: around near or "
        "near_stop_id, else the city of stay_id, else what the user has open, else the first "
        "stay, else the destination. If nothing is found there, the results come from a wider "
        "search and carry outside_area and distance_km. Set wide=true to search far away (a "
        "city for a new stay, an airport, a day trip). The returned place_id can be used in "
        "propose_changes.",
        SearchArgs,
        search_places,
        "viewer",
    ),
    Tool(
        "search_nearby",
        "Find places of one type (category) around near_stop_id or the city of stay_id, else "
        "what the user has open, else the first stay, else the destination. Returns at most "
        "8, nearest first, with distance in metres and opening hours where known. The "
        "returned place_id can be used in propose_changes.",
        NearbyArgs,
        search_nearby,
        "viewer",
    ),
    Tool(
        "search_accommodation",
        "Search hotels, hostels, campsites or addresses by name around a point or a stay of the "
        "trip (default: the first stop). The returned place_id can be used in set_lodging.",
        AccommodationArgs,
        search_accommodation,
        "viewer",
    ),
    Tool(
        "get_route_leg",
        "Drive distance, time and toll countries between two consecutive stops of the trip.",
        LegArgs,
        get_route_leg,
        "viewer",
    ),
    Tool(
        "run_feasibility",
        "Check the whole itinerary for problems (too much driving, closed places, no overnight "
        "stop, EV range, budget). Returns a list of issues.",
        NoArgs,
        run_feasibility,
        "viewer",
    ),
]
