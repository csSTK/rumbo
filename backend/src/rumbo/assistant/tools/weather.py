"""get_weather: the forecast for one day of the trip, through the weather source of the planner's
weather check (the place is chosen the same way: overnight stop, else last stop)."""

import logging
from datetime import UTC, datetime, timedelta
from typing import Any

from rumbo.assistant.tools.base import Output, Tool, ToolContext, ToolError
from rumbo.assistant.tools.read import DayArgs
from rumbo.integrations.weather import WeatherError
from rumbo.planner import service as planner
from rumbo.pois.place_names import place_name

logger = logging.getLogger(__name__)


def _none(note: str) -> Output:
    return Output({"note": note})


async def get_weather(ctx: ToolContext, args: DayArgs) -> Output:
    trip = ctx.trip
    day, place = await planner.weather_place(ctx.db, trip, args.day_id)
    if day is None:
        raise ToolError("Day not found in this trip.")
    if ctx.weather is None:
        raise ToolError("Weather is unavailable right now.")
    if trip.start_date is None:
        return _none("No forecast yet: the trip has no start date.")
    when = trip.start_date + timedelta(days=day.position)
    first = datetime.now(UTC).date()
    last = first + timedelta(days=planner.FORECAST_DAYS_AHEAD - 1)
    if not first <= when <= last:
        return _none(
            f"No forecast yet for {when.isoformat()}: forecasts cover today and the next "
            f"{planner.FORECAST_DAYS_AHEAD - 1} days."
        )
    if place is None:
        return _none("No forecast: this day has no stop with a place yet.")
    lon, lat = place.location
    try:
        forecasts = await ctx.weather.forecast((round(lon, 2), round(lat, 2)), when, when)
    except WeatherError as exc:
        logger.warning("Assistant weather lookup failed: %s", type(exc).__name__)
        raise ToolError("The weather service is unavailable right now, try again later.") from None
    fc = next((f for f in forecasts if f.date == when), None)
    if fc is None:
        return _none("No forecast available for this day.")
    data: dict[str, Any] = {
        "date": when,
        "location": place_name(place, ctx.locale),
        "weather_code_wmo": fc.weather_code,
        "temp_max_c": fc.temp_max,
        "temp_min_c": fc.temp_min,
        "precipitation_mm": fc.precipitation_mm,
        "precipitation_probability_pct": fc.precipitation_probability,
        "wind_gusts_kmh": fc.wind_gusts_kmh,
    }
    return Output(data)


WEATHER_TOOLS = [
    Tool(
        "get_weather",
        "Weather forecast for one day of the trip at its overnight place (else the last stop): "
        "temperatures, rain and wind gusts. Only available for today and the next two weeks; "
        "otherwise the result says there is no forecast yet.",
        DayArgs,
        get_weather,
        "viewer",
    ),
]
