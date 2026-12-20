"""Loads what the public calendar feed may show. Only the columns listed here are selected, so
confirmation codes, prices, travellers, attachments, notes, journal, private notes, checklist
and AI data cannot reach the output."""

import uuid
from collections import defaultdict
from datetime import datetime

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from rumbo.auth.models import User
from rumbo.bookings.models import Booking
from rumbo.calendar_feeds.ics import (
    CalBooking,
    CalDay,
    CalendarContent,
    CalLodging,
    CalTrip,
)
from rumbo.common.locales import resolve_locale
from rumbo.trips.models import Day, Lodging, Place, Stay, Stop, Trip


async def load_calendar_content(
    db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID | None = None
) -> CalendarContent | None:
    """The trip's calendar content in the subscriber's language (`users.locale`, English
    otherwise), or None when the trip does not exist (or is deleted)."""
    trip_row = (
        await db.execute(
            select(
                Trip.title,
                Trip.start_date,
                Place.name,
                Place.updated_at,
            )
            .outerjoin(Place, (Place.id == Trip.origin_place_id) & Place.deleted_at.is_(None))
            .where(Trip.id == trip_id, Trip.deleted_at.is_(None))
        )
    ).one_or_none()
    if trip_row is None:
        return None
    locale = "en"
    if user_id is not None:
        locale = resolve_locale(
            (await db.execute(select(User.locale).where(User.id == user_id))).scalar_one_or_none()
        )
    trip = CalTrip(
        title=trip_row[0],
        start_date=trip_row[1],
        origin_name=trip_row[2],
        origin_updated_at=trip_row[3],
    )

    stops: dict[uuid.UUID, list[tuple[str, datetime]]] = defaultdict(list)
    for day_id, name, updated in await db.execute(
        select(Stop.day_id, Place.name, Stop.updated_at)
        .join(Place, Place.id == Stop.place_id)
        .join(Day, Day.id == Stop.day_id)
        .where(Day.trip_id == trip_id, Stop.deleted_at.is_(None), Place.deleted_at.is_(None))
        .order_by(Stop.position, Stop.id)
    ):
        stops[day_id].append((name, updated))

    # A deleted stop still counts towards the day's change time, so the event's DTSTAMP and
    # LAST-MODIFIED never move backwards when a stop is removed.
    deleted_stop_change: dict[uuid.UUID, datetime] = {}
    for day_id, changed in await db.execute(
        select(Stop.day_id, func.max(func.greatest(Stop.updated_at, Stop.deleted_at)))
        .join(Day, Day.id == Stop.day_id)
        .where(Day.trip_id == trip_id, Stop.deleted_at.is_not(None))
        .group_by(Stop.day_id)
    ):
        deleted_stop_change[day_id] = changed

    day_rows = (
        await db.execute(
            select(
                Day.id,
                Day.position,
                Day.title,
                Day.lodging_id,
                Day.updated_at,
                Place.name,
                Place.updated_at,
            )
            .outerjoin(Stay, (Stay.id == Day.stay_id) & Stay.deleted_at.is_(None))
            .outerjoin(Place, (Place.id == Stay.place_id) & Place.deleted_at.is_(None))
            .where(Day.trip_id == trip_id, Day.deleted_at.is_(None))
            .order_by(Day.position, Day.id)
        )
    ).all()
    days = [
        CalDay(
            id=r[0],
            position=r[1],
            title=r[2],
            stay_place_name=r[5],
            stop_names=[n for n, _ in stops[r[0]]],
            updated_at=max(
                [
                    r[4],
                    *([r[6]] if r[6] else []),
                    *(u for _, u in stops[r[0]]),
                    *([deleted_stop_change[r[0]]] if r[0] in deleted_stop_change else []),
                ]
            ),
        )
        for r in day_rows
    ]

    lodging_days: dict[uuid.UUID, list[uuid.UUID]] = defaultdict(list)
    for r in day_rows:
        if r[3] is not None:
            lodging_days[r[3]].append(r[0])
    lodgings = [
        CalLodging(
            id=lid,
            place_name=name,
            place_address=address,
            day_ids=lodging_days[lid],
            updated_at=max(a, b),
        )
        for lid, name, address, a, b in await db.execute(
            select(Lodging.id, Place.name, Place.address, Lodging.updated_at, Place.updated_at)
            .join(Place, Place.id == Lodging.place_id)
            .where(
                Lodging.trip_id == trip_id,
                Lodging.deleted_at.is_(None),
                Place.deleted_at.is_(None),
            )
            .order_by(Lodging.id)
        )
        if lodging_days.get(lid)
    ]

    start_place = aliased(Place)
    end_place = aliased(Place)
    bookings = [
        CalBooking(
            id=r[0],
            type=r[1],
            provider=r[2],
            starts_at=r[3],
            ends_at=r[4],
            location=r[5] or r[8] or r[9] or None,
            start_zone=r[6] or r[11],
            end_zone=r[7],
            updated_at=max(x for x in (r[10], r[12], r[13]) if x is not None),
        )
        for r in await db.execute(
            select(
                Booking.id,
                Booking.type,
                Booking.provider,
                Booking.starts_at,
                Booking.ends_at,
                start_place.name,
                start_place.timezone,
                end_place.timezone,
                Booking.details["address"].as_string(),
                Booking.details["pickup_location"].as_string(),
                Booking.updated_at,
                Booking.timezone,
                start_place.updated_at,
                end_place.updated_at,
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
                Booking.starts_at.is_not(None),
            )
            .order_by(Booking.starts_at, Booking.id)
        )
    ]
    return CalendarContent(
        trip=trip, locale=locale, days=days, lodgings=lodgings, bookings=bookings
    )
