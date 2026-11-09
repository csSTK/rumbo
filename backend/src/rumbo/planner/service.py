"""Loads a trip's itinerary and runs the pure feasibility checks."""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.planner import feasibility as f
from rumbo.planner.schemas import IssueOut
from rumbo.trips.models import Day, Place, RouteLeg, Stop, Trip


async def check_trip(db: AsyncSession, trip: Trip) -> list[IssueOut]:
    days = (
        await db.scalars(
            select(Day)
            .where(Day.trip_id == trip.id, Day.deleted_at.is_(None))
            .order_by(Day.position)
        )
    ).all()
    day_ids = [d.id for d in days]
    rows = (
        await db.execute(
            select(Stop, Place)
            .outerjoin(Place, (Place.id == Stop.place_id) & Place.deleted_at.is_(None))
            .where(Stop.day_id.in_(day_ids), Stop.deleted_at.is_(None))
            .order_by(Stop.day_id, Stop.position)
        )
    ).all()
    legs = (
        await db.scalars(
            select(RouteLeg).where(RouteLeg.trip_id == trip.id, RouteLeg.deleted_at.is_(None))
        )
    ).all()
    issues = f.run_checks(
        f.TripData(
            start_date=trip.start_date,
            vehicle_profile=trip.vehicle_profile,
            max_drive_minutes_per_day=trip.max_drive_minutes_per_day,
            ev_range_km=trip.ev_range_km,
            daily_budget_minor=trip.daily_budget_minor,
            daily_budget_currency=trip.daily_budget_currency,
        ),
        [f.DayData(d.id, d.position, d.overnight_stop_id) for d in days],
        [_stop_data(s, p) for s, p in rows],
        [
            f.LegData(lg.from_stop_id, lg.to_stop_id, lg.mode, lg.distance_m, lg.duration_s)
            for lg in legs
        ],
    )
    return [IssueOut(**vars(i)) for i in issues]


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
    )
