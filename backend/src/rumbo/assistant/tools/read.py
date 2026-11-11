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

from rumbo.assistant.tools.base import Output, Tool, ToolContext, ToolError
from rumbo.integrations.geocoding import GeocodingError
from rumbo.planner import service as planner
from rumbo.pois import service as pois
from rumbo.trips import itinerary_service, legs, stays_service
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


async def _days(ctx: ToolContext) -> list[DayOut]:
    return await itinerary_service.list_days(ctx.db, ctx.trip.id)


def _stop_json(stop: StopOut) -> dict[str, Any]:
    return {
        "id": stop.id,
        "position": stop.position,
        "kind": stop.kind,
        "place": {
            "id": stop.place.id,
            "name": stop.place.name,
            "country": stop.place.country_code,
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
    names = dict(
        (
            await db.execute(
                select(Place.id, Place.name).where(Place.id.in_([s.place_id for s in stays]))
            )
        ).all()
    )
    return [
        {
            "id": s.id,
            "place": names.get(s.place_id),
            "nights": s.nights,
            "day_numbers": [d.position + 1 for d in days if d.stay_id == s.id],
        }
        for s in stays
    ]


async def get_trip(ctx: ToolContext, _args: NoArgs) -> Output:
    trip = ctx.trip
    days = await _days(ctx)
    return Output(
        {
            "title": trip.title,
            "start_date": trip.start_date,
            "end_date": trip.end_date,
            "travel_style": trip.travel_style,
            "vehicle_profile": trip.vehicle_profile,
            "max_drive_minutes_per_day": trip.max_drive_minutes_per_day,
            "ev_range_km": trip.ev_range_km,
            "daily_budget_minor": trip.daily_budget_minor,
            "daily_budget_currency": trip.daily_budget_currency,
            "your_role": ctx.role,
            "stays": await stays_overview(ctx.db, trip.id, days),
            "days": [
                {
                    "id": d.id,
                    "number": d.position + 1,
                    "date": trip.start_date + timedelta(days=d.position)
                    if trip.start_date
                    else None,
                    "title": d.title,
                    "stop_count": len(d.stops),
                    "stops": [s.place.name for s in d.stops],
                }
                for d in days
            ],
        }
    )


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
                    "stops": [_stop_json(s) for s in d.stops],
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
        found = await ctx.geocoder.search(args.query, bias)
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
                    "country": o.country_code,
                    "category": o.category,
                    "longitude": o.longitude,
                    "latitude": o.latitude,
                }
                for o in map(pois.to_out, places)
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
        "Summary of the current trip: settings, role and the list of days with their stops.",
        NoArgs,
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
