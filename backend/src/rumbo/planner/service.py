"""Loads a trip's itinerary and runs the pure feasibility checks and schedule."""

import logging
import uuid
from collections import defaultdict
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking
from rumbo.budget import fx
from rumbo.budget.models import Expense
from rumbo.holidays.service import (
    day_countries,
    day_date,
    destination_country,
    stored_holidays,
)
from rumbo.integrations.weather import (
    DailyForecast,
    WeatherError,
    WeatherRateLimitedError,
    WeatherSource,
    WeatherTimeoutError,
)
from rumbo.planner import feasibility as f
from rumbo.planner import schedule as sch
from rumbo.planner import transport as tr
from rumbo.planner.schemas import DayScheduleOut, DayWeatherOut, IssueOut, StopEtaOut
from rumbo.trips.legs import live_leg_clause
from rumbo.trips.models import Day, Lodging, Place, RouteLeg, Stop, Trip

logger = logging.getLogger(__name__)

# Open-Meteo forecasts reach 16 days from the place's local today (timezone=auto). We use the UTC
# date and stop one day short (today .. today + 14) so places west of UTC, whose local date can be
# a day behind, never request past the window (the provider answers 400 and the adapter does not
# clamp).
FORECAST_DAYS_AHEAD = 15
MAX_WEATHER_LOCATIONS = 5  # locations looked up per trip, each retried once at most


@dataclass(frozen=True)
class DayWeather:
    forecast: DailyForecast
    location_name: str | None


def _day_places(
    days: Sequence[Day], rows: Sequence[tuple[Stop, Place | None]]
) -> dict[uuid.UUID, Place]:
    """The place a day's weather is for: its overnight stop, else its last stop (needs a place)."""
    by_day: dict[uuid.UUID, list[tuple[Stop, Place | None]]] = defaultdict(list)
    for stop, place in rows:
        by_day[stop.day_id].append((stop, place))
    out: dict[uuid.UUID, Place] = {}
    for day in days:
        stops = by_day.get(day.id, [])
        chosen = next((p for s, p in stops if s.id == day.overnight_stop_id), None)
        if chosen is None and stops:
            chosen = stops[-1][1]
        if chosen is not None:
            out[day.id] = chosen
    return out


async def _weather_for_days(
    trip: Trip,
    days: Sequence[Day],
    rows: Sequence[tuple[Stop, Place | None]],
    source: WeatherSource | None,
    today: date | None = None,
) -> dict[uuid.UUID, DayWeather]:
    """Forecasts for the trip days inside the forecast window. Never raises: a provider
    failure skips that location (logged without details), so weather is simply missing."""
    if source is None or trip.start_date is None:
        return {}
    first = today or datetime.now(UTC).date()
    last = first + timedelta(days=FORECAST_DAYS_AHEAD - 1)
    places = _day_places(days, rows)
    groups: dict[tuple[float, float], list[tuple[Day, date, Place]]] = defaultdict(list)
    for day in days:
        when = trip.start_date + timedelta(days=day.position)
        place = places.get(day.id)
        if place is not None and first <= when <= last:
            lon, lat = place.location
            groups[(round(lon, 2), round(lat, 2))].append((day, when, place))
    out: dict[uuid.UUID, DayWeather] = {}
    for point, members in list(groups.items())[:MAX_WEATHER_LOCATIONS]:
        start = min(w for _, w, _ in members)
        end = max(w for _, w, _ in members)
        forecasts: list[DailyForecast] = []
        # On a provider error (not timeout/rate limit) retry once without the last day, so one
        # boundary day cannot drop the group.
        for attempt_end in (end, end - timedelta(days=1)):
            if attempt_end < start:
                break
            try:
                forecasts = await source.forecast(point, start, attempt_end)
                break
            except (WeatherTimeoutError, WeatherRateLimitedError) as exc:
                logger.warning("Weather lookup failed: %s", type(exc).__name__)
                break  # an outage or limit: do not spend a second request
            except WeatherError as exc:
                logger.warning("Weather lookup failed: %s", type(exc).__name__)
        by_date = {fc.date: fc for fc in forecasts}
        for day, when, place in members:
            if (fc := by_date.get(when)) is not None:
                out[day.id] = DayWeather(fc, place.name)
    return out


async def _load(
    db: AsyncSession, trip: Trip
) -> tuple[Sequence[Day], list[tuple[Stop, Place | None]]]:
    days = (
        await db.scalars(
            select(Day)
            .where(Day.trip_id == trip.id, Day.deleted_at.is_(None))
            .order_by(Day.position)
        )
    ).all()
    rows = (
        await db.execute(
            select(Stop, Place)
            .outerjoin(Place, (Place.id == Stop.place_id) & Place.deleted_at.is_(None))
            .where(Stop.day_id.in_([d.id for d in days]), Stop.deleted_at.is_(None))
            .order_by(Stop.day_id, Stop.position)
        )
    ).all()
    return days, [(s, p) for s, p in rows]


async def weather_place(
    db: AsyncSession, trip: Trip, day_id: uuid.UUID
) -> tuple[Day | None, Place | None]:
    """(the live day of the trip, the place its weather is for: overnight stop, else last
    stop). Same choice as the weather check and `trip_weather`."""
    days, rows = await _load(db, trip)
    day = next((d for d in days if d.id == day_id), None)
    if day is None:
        return None, None
    return day, _day_places(days, rows).get(day_id)


async def trip_weather(
    db: AsyncSession, trip: Trip, source: WeatherSource | None
) -> list[DayWeatherOut]:
    days, rows = await _load(db, trip)
    found = await _weather_for_days(trip, days, rows, source)
    return [
        DayWeatherOut(day_id=d.id, location_name=w.location_name, **vars(w.forecast))
        for d in days
        if (w := found.get(d.id)) is not None
    ]


async def trip_day_numbers(db: AsyncSession, trip: Trip) -> set[int]:
    """The day numbers (1-based, as shown to users) of the trip's live days. Read-only."""
    positions = await db.scalars(
        select(Day.position).where(Day.trip_id == trip.id, Day.deleted_at.is_(None))
    )
    return {p + 1 for p in positions}


async def live_day_count(db: AsyncSession, trip: Trip) -> int:
    """How many live days the trip has: the position where apply appends a draft's days."""
    return (
        await db.scalar(
            select(func.count())
            .select_from(Day)
            .where(Day.trip_id == trip.id, Day.deleted_at.is_(None))
        )
    ) or 0


async def holiday_flags(
    db: AsyncSession, trip: Trip, days: Sequence[Day]
) -> dict[uuid.UUID, bool | str]:
    """Day id -> the holiday's local name (True when it has none) when the stored holidays (DB
    only, never fetched here) have that day's date for the day's country (its stay, else its last
    stop, else the trip destination's, the same rule as `holidays.service.prompt_holidays`).
    Empty for an undated trip or days without a country."""
    dated = {d.id: day_date(trip, d) for d in days}
    dates = [x for x in dated.values() if x is not None]
    if not dates:
        return {}
    countries = await day_countries(db, trip)
    destination = await destination_country(db, trip)
    resolved = {d.id: countries.get(d.id) or destination for d in days}
    stored = await stored_holidays(db, {c for c in resolved.values() if c}, min(dates), max(dates))
    return {
        day_id: stored[(country.upper(), when)][0].local_name or True
        for day_id, when in dated.items()
        if when is not None
        and (country := resolved.get(day_id))
        and (country.upper(), when) in stored
    }


async def check_trip(
    db: AsyncSession, trip: Trip, weather: WeatherSource | None = None
) -> list[IssueOut]:
    """Feasibility issues. Weather is only checked when a `weather` source is passed (the
    feasibility endpoints do; assistant tools, schedule and drafts do not)."""
    days, rows = await _load(db, trip)
    legs = (
        await db.scalars(select(RouteLeg).where(RouteLeg.trip_id == trip.id, live_leg_clause()))
    ).all()
    lodging_ids = set(
        await db.scalars(
            select(Lodging.id).where(Lodging.trip_id == trip.id, Lodging.deleted_at.is_(None))
        )
    )
    issues = f.run_checks(
        f.TripData(
            travel_style=trip.travel_style,
            start_date=trip.start_date,
            vehicle_profile=trip.vehicle_profile,
            max_drive_minutes_per_day=trip.max_drive_minutes_per_day,
            ev_range_km=trip.ev_range_km,
            daily_budget_minor=trip.daily_budget_minor,
            daily_budget_currency=trip.daily_budget_currency,
        ),
        await _day_data(db, trip, days, rows, lodging_ids),
        [_stop_data(s, p) for s, p in rows],
        [
            f.LegData(
                lg.from_stop_id,
                lg.to_stop_id,
                lg.mode,
                lg.distance_m,
                lg.duration_s,
                lg.origin_end,
                lg.unpaved_m,
                lg.has_ferry,
            )
            for lg in legs
        ],
        extra_costs_minor=await planned_costs_by_day(db, trip, days),
        holidays=await holiday_flags(db, trip, days),
        forecasts={
            day_id: w.forecast
            for day_id, w in (await _weather_for_days(trip, days, rows, weather)).items()
        },
    )
    return [IssueOut(**vars(i)) for i in issues]


def _booking_date(b: Booking) -> date | None:
    """The calendar date a booking starts on, in its own zone (UTC when it has none)."""
    if b.starts_at is None:
        return None
    try:
        return b.starts_at.astimezone(ZoneInfo(b.timezone) if b.timezone else UTC).date()
    except ZoneInfoNotFoundError:
        return b.starts_at.astimezone(UTC).date()


async def planned_costs_by_day(
    db: AsyncSession, trip: Trip, days: Sequence[Day]
) -> dict[uuid.UUID, int]:
    """Per-day planned costs in the daily budget currency (minor units) for the budget check.

    Counted: a priced booking on its start day (a multi-day booking counts once, on that day;
    needs the trip's start date and a booking start time), and an expense on its day (`day_id`,
    else `spent_on`). A booking that has a live expense linked to it is skipped, since the
    expense is the real cost. Expenses convert from the trip currency, bookings from their own.
    A cost whose currency has no usable rate is skipped: the check never fails over FX.
    """
    target = trip.daily_budget_currency
    if trip.daily_budget_minor is None or target is None or not days:
        return {}
    by_date = (
        {trip.start_date + timedelta(days=d.position): d.id for d in days}
        if trip.start_date
        else {}
    )
    expenses = (
        await db.scalars(
            select(Expense).where(Expense.trip_id == trip.id, Expense.deleted_at.is_(None))
        )
    ).all()
    bookings = (
        await db.scalars(
            select(Booking).where(
                Booking.trip_id == trip.id,
                Booking.deleted_at.is_(None),
                Booking.price_minor.is_not(None),
                Booking.currency.is_not(None),
            )
        )
    ).all()
    day_ids = {d.id for d in days}
    paid_bookings = {e.booking_id for e in expenses if e.booking_id}
    costs: list[tuple[uuid.UUID, int, str, date]] = []
    for e in expenses:
        day_id = e.day_id if e.day_id in day_ids else by_date.get(e.spent_on)
        if day_id:
            costs.append((day_id, e.amount_trip_minor, trip.currency, e.spent_on))
    for b in bookings:
        when = _booking_date(b)
        day_id = by_date.get(when) if when else None
        if day_id and b.id not in paid_bookings and b.price_minor is not None and b.currency:
            costs.append((day_id, b.price_minor, b.currency, when))  # type: ignore[arg-type]
    out: dict[uuid.UUID, int] = defaultdict(int)
    for day_id, amount, currency, on in costs:
        try:
            out[day_id] += (await fx.convert(db, amount, currency, target, on)).amount_minor
        except fx.FxError:
            logger.warning("budget check: no usable %s to %s rate, cost skipped", currency, target)
    return dict(out)


async def transport_by_day(
    db: AsyncSession,
    trip: Trip,
    days: Sequence[Day],
    rows: Sequence[tuple[Stop, Place | None]],
) -> dict[int, list[tr.DayTransport]]:
    """Transport windows by day position from the trip's live flight/train/bus/ferry bookings."""
    if trip.start_date is None:
        return {}
    found = (
        (
            await db.execute(
                select(Booking).where(
                    Booking.trip_id == trip.id,
                    Booking.deleted_at.is_(None),
                    Booking.type.in_(tr.TRANSPORT_TYPES),
                    Booking.starts_at.is_not(None),
                    Booking.ends_at.is_not(None),
                )
            )
        )
        .scalars()
        .all()
    )
    if not found:
        return {}
    place_ids = {p for b in found for p in (b.start_place_id, b.end_place_id) if p}
    places = (
        {p.id: p for p in (await db.scalars(select(Place).where(Place.id.in_(place_ids)))).all()}
        if place_ids
        else {}
    )
    position = {d.id: d.position for d in days}
    day_zones: dict[int, str] = {}
    for stop, place in rows:  # rows are ordered by day, stop position: first stop wins
        if place is not None and stop.day_id in position:
            day_zones.setdefault(position[stop.day_id], place.timezone)
    bookings = []
    for b in found:
        start = places.get(b.start_place_id) if b.start_place_id else None
        end = places.get(b.end_place_id) if b.end_place_id else None
        details = b.details or {}
        number = details.get("flight_number") or details.get("train_number") or details.get("line")
        bookings.append(
            tr.TransportBooking(
                id=str(b.id),
                kind=b.type,
                starts_at=b.starts_at,
                ends_at=b.ends_at,
                number=str(number) if number else None,
                from_name=start.name if start else None,
                to_name=end.name if end else None,
                from_zone=start.timezone if start else None,
                to_zone=end.timezone if end else None,
            )
        )
    return tr.transport_windows(bookings, trip.start_date, day_zones)


async def day_transport(db: AsyncSession, trip: Trip) -> dict[int, list[tr.DayTransport]]:
    """Transport windows by day position for a trip (loads its days and stops itself)."""
    days, rows = await _load(db, trip)
    return await transport_by_day(db, trip, days, rows)


async def _day_data(
    db: AsyncSession,
    trip: Trip,
    days: Sequence[Day],
    rows: Sequence[tuple[Stop, Place | None]],
    lodging_ids: set[uuid.UUID],
) -> list[f.DayData]:
    windows = await transport_by_day(db, trip, days, rows)
    overnight = tr.overnight_positions(windows)
    return [
        f.DayData(
            d.id,
            d.position,
            d.overnight_stop_id,
            d.lodging_id in lodging_ids,
            d.position in overnight,
            tuple(windows.get(d.position, ())),
        )
        for d in days
    ]


def _stop_data(stop: Stop, place: Place | None) -> f.StopData:
    return f.StopData(
        id=stop.id,
        day_id=stop.day_id,
        position=stop.position,
        kind=stop.kind,
        name=place.name if place else None,
        place_resolved=place is not None,
        opening_hours=place.opening_hours if place else None,
        planned_arrival=stop.planned_arrival,
        planned_departure=stop.planned_departure,
        duration_minutes=stop.duration_minutes,
        price_hint_minor=place.price_hint_minor if place else None,
        price_hint_currency=place.price_hint_currency if place else None,
        lon=place.location[0] if place else None,
        lat=place.location[1] if place else None,
        timezone=place.timezone if place else None,
    )


async def day_schedule(db: AsyncSession, trip: Trip, day_id: uuid.UUID) -> DayScheduleOut | None:
    """ETAs for one day from live legs, plus the feasibility issues of that day; None if the
    day is not a live day of this trip."""
    day = await db.scalar(
        select(Day).where(Day.id == day_id, Day.trip_id == trip.id, Day.deleted_at.is_(None))
    )
    if day is None:
        return None
    stops = (
        await db.scalars(
            select(Stop)
            .where(Stop.day_id == day.id, Stop.deleted_at.is_(None))
            .order_by(Stop.position)
        )
    ).all()
    stop_ids = [s.id for s in stops]
    legs = (
        await db.scalars(
            select(RouteLeg).where(
                RouteLeg.trip_id == trip.id,
                live_leg_clause(),
                RouteLeg.to_stop_id.in_(stop_ids),
            )
        )
    ).all()
    etas = sch.compute_schedule(
        f.DAY_START,
        [
            sch.ScheduleStop(
                s.id, s.kind, s.planned_arrival, s.planned_departure, s.duration_minutes
            )
            for s in stops
        ],
        [
            sch.ScheduleLeg(lg.from_stop_id, lg.to_stop_id, lg.mode, lg.duration_s)
            for lg in legs
            if lg.from_stop_id is not None and lg.to_stop_id is not None
        ],
    )
    issues = [i for i in await check_trip(db, trip) if i.day_id == day.id]
    return DayScheduleOut(
        day_id=day.id,
        day_start=f.DAY_START,
        stops=[StopEtaOut(**vars(e)) for e in etas],
        issues=issues,
    )
