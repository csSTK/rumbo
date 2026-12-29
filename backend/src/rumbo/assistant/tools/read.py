"""Read tools: thin adapters over the trip, itinerary, legs, places and planner services.

Every tool works on `ctx.trip` only. Ids from the model are looked up inside that trip's live
days and stops, so an id of another trip is simply "not found".
"""

import uuid
from datetime import timedelta
from typing import Annotated, Any

from pydantic import BaseModel, ConfigDict, Field
from pydantic.types import StringConstraints
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant.tools.base import Output, Tool, ToolContext, ToolError, compact
from rumbo.integrations.country import known_country as resolve_country
from rumbo.integrations.geocoding import GeocodingError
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
from rumbo.trips import itinerary_service, legs, lodgings_service, stays_service
from rumbo.trips.itinerary_schemas import DayOut, StopOut
from rumbo.trips.models import Place

MAX_RESULTS = 8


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


def _stop_json(stop: StopOut) -> dict[str, Any]:
    return {
        "id": stop.id,
        "position": stop.position,
        "kind": stop.kind,
        "place": {
            "id": stop.place.id,
            "name": stop.place.name,
            **_country_item(stop.place.country_code, stop.place.longitude, stop.place.latitude),
            "longitude": stop.place.longitude,
            "latitude": stop.place.latitude,
        },
        "arrival": stop.planned_arrival.strftime("%H:%M") if stop.planned_arrival else None,
        "departure": stop.planned_departure.strftime("%H:%M") if stop.planned_departure else None,
        "duration_minutes": stop.duration_minutes,
        "notes": stop.notes,
    }


async def stays_overview(
    db: AsyncSession, trip_id: uuid.UUID, days: list[DayOut]
) -> list[dict[str, Any]]:
    """The trip's live stays in order: id, place name, nights and the numbers of its days."""
    stays = await stays_service.list_stays(db, trip_id)
    rows = (
        (await db.execute(select(Place).where(Place.id.in_([s.place_id for s in stays]))))
        .scalars()
        .all()
    )
    names = {p.id: p.name for p in rows}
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
) -> list[dict[str, Any]]:
    """The trip's live lodgings: id, place and the numbers of the days they cover. `id_days`
    limits the listed `day_ids` to those days (a get_trip page); None lists all."""
    number = {d.id: d.position + 1 for d in days}
    listed = None if id_days is None else {d.id for d in id_days}
    return [
        {
            "id": x.id,
            "place_id": x.place_id,
            "place": x.place.name,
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
            select(Place.name, Place.timezone).where(
                Place.id == ctx.trip.origin_place_id, Place.deleted_at.is_(None)
            )
        )
    ).first()
    return (row[0], row[1]) if row else (None, None)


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
    stays = await stays_overview(ctx.db, trip.id, days)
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
                x for x in await lodgings_overview(ctx.db, trip.id, days, page) if on_page(x)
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
                    "stops": [s.place.name for s in d.stops],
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
                    "stops": [_stop_json(s) for s in d.stops],
                    "transport": await _day_transport(ctx, d.position),
                }
            )
    raise ToolError("Day not found in this trip.")


async def search_places(ctx: ToolContext, args: SearchArgs) -> Output:
    if args.near is not None and args.near_stop_id is not None:
        raise ToolError("Give either near or near_stop_id, not both.")
    stops = [s for d in await _days(ctx) for s in d.stops]
    bias: tuple[float, float] | None = None
    if args.near is not None:
        bias = (args.near.longitude, args.near.latitude)
    else:
        anchor = None
        if args.near_stop_id is not None:
            anchor = next((s for s in stops if s.id == args.near_stop_id), None)
            if anchor is None:
                raise ToolError("Stop not found in this trip.")
        elif stops:
            anchor = stops[0]
        if anchor is not None:
            bias = (anchor.place.longitude, anchor.place.latitude)
    try:
        found = await ctx.geocoder.search(args.query, bias, lang=ctx.locale[:2])
    except GeocodingError:
        raise ToolError("Place search is unavailable right now.") from None
    places = await pois.upsert_places(ctx.db, found[:MAX_RESULTS])
    ctx.known_place_ids.update(p.id for p in places)
    return Output(
        {
            "places": [
                {
                    "place_id": o.id,
                    "name": o.name,
                    "address": o.address,
                    **_country_item(o.country_code, o.longitude, o.latitude),
                    "category": o.category,
                    "longitude": o.longitude,
                    "latitude": o.latitude,
                }
                for o in map(pois.to_out, places)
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
                    "name": o.name,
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
        "Search places (sights, campsites, charging stops, towns) by name or type. Results are "
        "biased to a point or a stop of the trip (default: the first stop). The returned "
        "place_id can be used in propose_changes.",
        SearchArgs,
        search_places,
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
