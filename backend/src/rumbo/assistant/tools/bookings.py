"""get_bookings: the trip's bookings for the model, without anything secret.

Only title (provider), type, local start/end times, place names and the travellers' names leave
here: never confirmation codes, attachments, prices, provider refs, typed details or email
import drafts. Names and titles are user or email text; the chat wraps tool results in
<tool_data>.
"""

import uuid
from datetime import date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import select

from rumbo.assistant.tools.base import Output, Tool, ToolContext, ToolError
from rumbo.assistant.tools.read import Args
from rumbo.auth.models import User
from rumbo.bookings.models import Booking
from rumbo.pois.place_names import place_name
from rumbo.trips import itinerary_service
from rumbo.trips.models import Place, TripMember

MAX_BOOKINGS = 60
UNNAMED_MEMBER = "A member"


class BookingsArgs(Args):
    day_id: uuid.UUID | None = None


def _zone(name: str | None) -> ZoneInfo | None:
    try:
        return ZoneInfo(name) if name else None
    except ZoneInfoNotFoundError, ValueError:
        return None


def _local(moment: datetime | None, zone: ZoneInfo | None) -> datetime | None:
    return moment.astimezone(zone) if moment is not None and zone is not None else moment


def _on_day(start: datetime | None, end: datetime | None, day: date) -> bool:
    if start is None:
        return False
    return start.date() <= day <= (end or start).date()


async def get_bookings(ctx: ToolContext, args: BookingsArgs) -> Output:
    trip = ctx.trip
    day_date: date | None = None
    day_stops: set[uuid.UUID] = set()
    if args.day_id is not None:
        day = next(
            (d for d in await itinerary_service.list_days(ctx.db, trip.id) if d.id == args.day_id),
            None,
        )
        if day is None:
            raise ToolError("Day not found in this trip.")
        if trip.start_date is not None:
            day_date = trip.start_date + timedelta(days=day.position)
        day_stops = {s.id for s in day.stops}
    bookings = (
        await ctx.db.scalars(
            select(Booking)
            .where(Booking.trip_id == trip.id, Booking.deleted_at.is_(None))
            .order_by(Booking.starts_at.asc().nulls_last(), Booking.created_at, Booking.id)
        )
    ).all()
    place_ids = {i for b in bookings for i in (b.start_place_id, b.end_place_id) if i}
    places = {
        p.id: p
        for p in (
            await ctx.db.scalars(
                select(Place).where(Place.id.in_(place_ids), Place.deleted_at.is_(None))
            )
        ).all()
    }
    names = {
        uid: name or UNNAMED_MEMBER
        for uid, name in (
            await ctx.db.execute(
                select(TripMember.user_id, User.display_name)
                .join(User, User.id == TripMember.user_id)
                .where(TripMember.trip_id == trip.id)
            )
        ).all()
    }
    out: list[dict[str, Any]] = []
    for b in bookings:
        start_place = places.get(b.start_place_id) if b.start_place_id else None
        end_place = places.get(b.end_place_id) if b.end_place_id else None
        zone = _zone(b.timezone) or _zone(start_place.timezone if start_place else None)
        starts, ends = _local(b.starts_at, zone), _local(b.ends_at, zone)
        if args.day_id is not None and not (
            b.stop_id in day_stops or (day_date is not None and _on_day(starts, ends, day_date))
        ):
            continue
        travellers = [names[i] for i in b.traveller_ids if i in names]
        out.append(
            {
                "id": b.id,
                "title": b.provider,
                "type": b.type,
                "starts": starts.strftime("%Y-%m-%dT%H:%M") if starts else None,
                "ends": ends.strftime("%Y-%m-%dT%H:%M") if ends else None,
                "timezone": b.timezone or (start_place.timezone if start_place else None),
                "place": place_name(start_place, ctx.locale) if start_place else None,
                "end_place": place_name(end_place, ctx.locale) if end_place else None,
                "travellers": travellers or "everyone",
            }
        )
    return Output({"bookings": out[:MAX_BOOKINGS], "truncated": len(out) > MAX_BOOKINGS or None})


BOOKINGS_TOOLS = [
    Tool(
        "get_bookings",
        "The trip's bookings (flights, trains, stays, activities): provider as title, type, local "
        "start and end, place names and who travels (names, or 'everyone'). Optionally only "
        "those on one day. No confirmation numbers, prices or tickets.",
        BookingsArgs,
        get_bookings,
        "viewer",
    ),
]
