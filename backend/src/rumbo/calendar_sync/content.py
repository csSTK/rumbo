"""Loads what calendar sync may write for one member. Only the columns listed here are selected,
so confirmation codes, prices, travellers, attachments, notes, private notes, journal, wishlist
and packing items cannot reach the mapping."""

import uuid
from collections import defaultdict

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from rumbo.auth.models import User
from rumbo.bookings.models import Booking
from rumbo.calendar_feeds.content import _number as number_of
from rumbo.calendar_sync.mapping import (
    TRANSPORT_TYPES,
    SyncBooking,
    SyncContent,
    SyncDay,
    SyncLodging,
    SyncStop,
)
from rumbo.common.locales import resolve_locale
from rumbo.pois.place_names import place_name_expr
from rumbo.trips.models import Day, Lodging, Place, Stop, Trip


async def load_sync_content(
    db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID
) -> SyncContent | None:
    """The trip's sync content in the member's language (`users.locale`), or None when the trip
    does not exist (or is deleted)."""
    start_date = (
        await db.execute(
            select(Trip.start_date).where(Trip.id == trip_id, Trip.deleted_at.is_(None))
        )
    ).one_or_none()
    if start_date is None:
        return None
    locale = resolve_locale(
        (await db.execute(select(User.locale).where(User.id == user_id))).scalar_one_or_none()
    )

    day_rows = (
        await db.execute(
            select(Day.id, Day.position, Day.title, Day.lodging_id, Day.version)
            .where(Day.trip_id == trip_id, Day.deleted_at.is_(None))
            .order_by(Day.position, Day.id)
        )
    ).all()
    # The day's zone is the first stop's (any kind, as the shared resolver in
    # bookings/transport_days.py), even when that stop has no planned time. Only the zone is read.
    first_zone: dict[uuid.UUID, str] = {}
    for day_id, zone in await db.execute(
        select(Stop.day_id, Place.timezone)
        .join(Place, Place.id == Stop.place_id)
        .join(Day, Day.id == Stop.day_id)
        .where(
            Day.trip_id == trip_id,
            Day.deleted_at.is_(None),
            Stop.deleted_at.is_(None),
            Place.deleted_at.is_(None),
        )
        .order_by(Day.position, Stop.position, Stop.id)
    ):
        first_zone.setdefault(day_id, zone)
    days = [SyncDay(r[0], r[1], r[2], first_zone.get(r[0]), r[4]) for r in day_rows]

    stops = [
        SyncStop(
            id=r[0],
            day_id=r[1],
            position=r[2],
            place_name=r[3],
            place_address=r[4],
            place_zone=r[5],
            planned_arrival=r[6],
            planned_departure=r[7],
            duration_minutes=r[8],
            version=r[9],
        )
        for r in await db.execute(
            select(
                Stop.id,
                Stop.day_id,
                Stop.position,
                place_name_expr(Place, locale),
                Place.address,
                Place.timezone,
                Stop.planned_arrival,
                Stop.planned_departure,
                Stop.duration_minutes,
                Stop.version,
            )
            .join(Place, Place.id == Stop.place_id)
            .join(Day, Day.id == Stop.day_id)
            .where(
                Day.trip_id == trip_id,
                Day.deleted_at.is_(None),
                Stop.deleted_at.is_(None),
                Place.deleted_at.is_(None),
                Stop.planned_arrival.is_not(None),
            )
            .order_by(Stop.position, Stop.id)
        )
    ]

    lodging_days: dict[uuid.UUID, list[uuid.UUID]] = defaultdict(list)
    for r in day_rows:
        if r[3] is not None:
            lodging_days[r[3]].append(r[0])
    lodgings = [
        SyncLodging(
            id=r[0],
            place_name=r[1],
            place_address=r[2],
            place_zone=r[3],
            day_ids=lodging_days[r[0]],
            booking_starts_at=r[4],
            booking_ends_at=r[5],
            version=r[6],
        )
        for r in await db.execute(
            select(
                Lodging.id,
                place_name_expr(Place, locale),
                Place.address,
                Place.timezone,
                Booking.starts_at,
                Booking.ends_at,
                Lodging.version,
            )
            .join(Place, Place.id == Lodging.place_id)
            .outerjoin(Booking, (Booking.id == Lodging.booking_id) & Booking.deleted_at.is_(None))
            .where(
                Lodging.trip_id == trip_id,
                Lodging.deleted_at.is_(None),
                Place.deleted_at.is_(None),
            )
            .order_by(Lodging.id)
        )
        if lodging_days.get(r[0])
    ]

    start_place = aliased(Place)
    end_place = aliased(Place)
    bookings = [
        SyncBooking(
            id=r[0],
            type=r[1],
            provider=r[2],
            starts_at=r[3],
            ends_at=r[4],
            start_place_name=r[5],
            start_zone=r[6],
            end_zone=r[7],
            booking_zone=r[8],
            version=r[9],
            number=number_of(r[1], r[10], r[11], r[12], r[13]),
            end_place_name=r[14],
        )
        for r in await db.execute(
            select(
                Booking.id,
                Booking.type,
                Booking.provider,
                Booking.starts_at,
                Booking.ends_at,
                place_name_expr(start_place, locale),
                start_place.timezone,
                end_place.timezone,
                Booking.timezone,
                Booking.version,
                Booking.details["flight_number"].as_string(),
                Booking.details["train_number"].as_string(),
                Booking.details["line"].as_string(),
                Booking.details["route_number"].as_string(),
                place_name_expr(end_place, locale),
            )
            .outerjoin(
                start_place,
                (start_place.id == Booking.start_place_id) & start_place.deleted_at.is_(None),
            )
            .outerjoin(
                end_place, (end_place.id == Booking.end_place_id) & end_place.deleted_at.is_(None)
            )
            .where(
                Booking.trip_id == trip_id,
                Booking.deleted_at.is_(None),
                Booking.type.in_(TRANSPORT_TYPES),
                Booking.starts_at.is_not(None),
            )
            .order_by(Booking.starts_at, Booking.id)
        )
    ]
    return SyncContent(
        start_date=start_date[0],
        locale=locale,
        days=days,
        stops=stops,
        lodgings=lodgings,
        bookings=bookings,
    )
