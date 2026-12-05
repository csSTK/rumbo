"""Transport windows by day position for a trip, loaded from its live bookings.

One helper for every consumer (planner feasibility, AI prompts, the stay fill in
`trips/stays_service.py`) so they agree on which days are travel days."""

from collections.abc import Sequence

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings import transport_windows as tr
from rumbo.bookings.models import Booking
from rumbo.trips.models import Day, Place, Stop, Trip


async def load_days_and_stops(
    db: AsyncSession, trip: Trip
) -> tuple[Sequence[Day], list[tuple[Stop, Place | None]]]:
    """Live days (by position) and their live stops with places (by day, stop position)."""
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
    days, rows = await load_days_and_stops(db, trip)
    return await transport_by_day(db, trip, days, rows)
