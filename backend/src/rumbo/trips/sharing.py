"""Share links: a read-only public view of a trip and "copy to my trips".

The link token is random (`secrets.token_urlsafe`), returned once and stored as a SHA-256
hash. A trip has at most one active link: creating a new one revokes the old one (the
trip row is locked so concurrent creates cannot leave two). Unknown, revoked and
deleted-trip tokens are indistinguishable (404). Copying clones only what the public view
shows (no notes, no budget) into a new trip owned by the caller, in ONE transaction through
the itinerary services; legs are routed after the commit.
"""

import logging
import secrets
import uuid
from datetime import UTC, date, datetime, timedelta
from typing import cast

from fastapi import HTTPException, status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import hash_token
from rumbo.integrations.routing import Router
from rumbo.trips import itinerary_service, legs
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import DayCreate, DayUpdate, StopCreate, StopKind
from rumbo.trips.models import Day, Lodging, Place, Stay, Stop, Trip, TripMember, TripShareLink
from rumbo.trips.schemas import TripOut
from rumbo.trips.service import _out
from rumbo.trips.sharing_schemas import (
    SharedDay,
    SharedDestination,
    SharedLeg,
    SharedOriginLeg,
    SharedPlace,
    SharedStay,
    SharedStop,
    SharedTripInfo,
    SharedTripOut,
    ShareLinkOut,
    ShareLinkStatus,
)
from rumbo.wishlist.models import WishlistItem

logger = logging.getLogger(__name__)


def link_not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Shared trip not found")


async def create_link(
    db: AsyncSession,
    access: TripAccess,
    include_origin: bool = False,
    include_wishlist: bool = False,
) -> ShareLinkOut:
    trip_id = access.trip.id
    await db.execute(select(Trip.id).where(Trip.id == trip_id).with_for_update())
    now = datetime.now(UTC)
    await db.execute(
        update(TripShareLink)
        .where(TripShareLink.trip_id == trip_id, TripShareLink.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    token = secrets.token_urlsafe(32)
    link = TripShareLink(
        trip_id=trip_id,
        token_hash=hash_token(token),
        created_by_user_id=access.user.id,
        include_origin=include_origin,
        include_wishlist=include_wishlist,
    )
    db.add(link)
    await db.commit()
    await db.refresh(link)
    return ShareLinkOut(
        token=token,
        created_at=link.created_at,
        include_origin=include_origin,
        include_wishlist=include_wishlist,
    )


async def _active_link(db: AsyncSession, trip_id: uuid.UUID) -> TripShareLink | None:
    return await db.scalar(
        select(TripShareLink).where(
            TripShareLink.trip_id == trip_id, TripShareLink.revoked_at.is_(None)
        )
    )


async def link_status(db: AsyncSession, access: TripAccess) -> ShareLinkStatus:
    link = await _active_link(db, access.trip.id)
    if link is None:
        return ShareLinkStatus(
            active=False, created_at=None, include_origin=False, include_wishlist=False
        )
    return ShareLinkStatus(
        active=True,
        created_at=link.created_at,
        include_origin=link.include_origin,
        include_wishlist=link.include_wishlist,
    )


async def set_link_options(
    db: AsyncSession,
    access: TripAccess,
    include_origin: bool | None = None,
    include_wishlist: bool | None = None,
) -> ShareLinkStatus:
    """Change the flags on the active link (None = unchanged); the token stays. 404 without
    an active link."""
    await db.execute(select(Trip.id).where(Trip.id == access.trip.id).with_for_update())
    link = await _active_link(db, access.trip.id)
    if link is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No active share link")
    if include_origin is not None:
        link.include_origin = include_origin
    if include_wishlist is not None:
        link.include_wishlist = include_wishlist
    await db.commit()
    await db.refresh(link)
    return ShareLinkStatus(
        active=True,
        created_at=link.created_at,
        include_origin=link.include_origin,
        include_wishlist=link.include_wishlist,
    )


async def revoke_link(db: AsyncSession, access: TripAccess) -> None:
    """Idempotent: no active link is fine."""
    await db.execute(
        update(TripShareLink)
        .where(TripShareLink.trip_id == access.trip.id, TripShareLink.revoked_at.is_(None))
        .values(revoked_at=datetime.now(UTC))
    )
    await db.commit()


async def resolve_link(db: AsyncSession, token: str) -> tuple[Trip, bool, bool]:
    """The trip behind an active link, whether the link shows its origin and whether copies
    include the wishlist, else 404 (same answer for every failure)."""
    row = (
        await db.execute(
            select(Trip, TripShareLink.include_origin, TripShareLink.include_wishlist)
            .join(TripShareLink, TripShareLink.trip_id == Trip.id)
            .where(
                TripShareLink.token_hash == hash_token(token),
                TripShareLink.revoked_at.is_(None),
                Trip.deleted_at.is_(None),
            )
        )
    ).first()
    if row is None:
        raise link_not_found()
    return row[0], row[1], row[2]


async def _live_itinerary(
    db: AsyncSession, trip_id: uuid.UUID
) -> list[tuple[Day, list[tuple[Stop, Place]]]]:
    days = list(
        await db.scalars(
            select(Day)
            .where(Day.trip_id == trip_id, Day.deleted_at.is_(None))
            .order_by(Day.position)
        )
    )
    rows = await db.execute(
        select(Stop, Place)
        .join(Place, Place.id == Stop.place_id)
        .where(Stop.day_id.in_([d.id for d in days]), Stop.deleted_at.is_(None))
        .order_by(Stop.day_id, Stop.position)
    )
    by_day: dict[uuid.UUID, list[tuple[Stop, Place]]] = {d.id: [] for d in days}
    for stop, place in rows.all():
        by_day[stop.day_id].append((stop, place))
    return [(d, by_day[d.id]) for d in days]


async def _live_lodging_places(db: AsyncSession, trip_id: uuid.UUID) -> dict[uuid.UUID, Place]:
    """Live lodging id -> its place. Notes and booking stay behind."""
    rows = await db.execute(
        select(Lodging.id, Place)
        .join(Place, Place.id == Lodging.place_id)
        .where(Lodging.trip_id == trip_id, Lodging.deleted_at.is_(None))
    )
    return {lodging_id: place for lodging_id, place in rows.all()}


async def _live_stays(db: AsyncSession, trip_id: uuid.UUID) -> list[tuple[Stay, Place]]:
    """Live stays in order with their places. Notes stay behind."""
    rows = await db.execute(
        select(Stay, Place)
        .join(Place, Place.id == Stay.place_id)
        .where(Stay.trip_id == trip_id, Stay.deleted_at.is_(None), Place.deleted_at.is_(None))
        .order_by(Stay.position)
    )
    return list(rows.all())


async def shared_view(db: AsyncSession, trip: Trip, include_origin: bool = False) -> SharedTripOut:
    itinerary = await _live_itinerary(db, trip.id)
    lodging_places = await _live_lodging_places(db, trip.id)
    stays = await _live_stays(db, trip.id)
    stay_position = {stay.id: stay.position for stay, _ in stays}
    # The origin (home) is shown only when the owner opted in on this link. A soft-deleted
    # origin place yields no origin legs (`legs.origin_pairs` skips it).
    all_legs = [leg for leg in await legs.list_legs(db, trip) if leg.status == "computed"]
    computed = [leg for leg in all_legs if leg.origin_end is None]
    origin = (
        await db.get(Place, trip.origin_place_id)
        if include_origin and trip.origin_place_id is not None
        else None
    )
    if origin is not None and origin.deleted_at is not None:
        origin = None
    origin_legs = (
        [
            SharedOriginLeg(
                origin_end=leg.origin_end,
                stop_id=stop_id,
                mode=leg.mode or "drive",
                distance_m=leg.distance_m or 0,
                duration_s=leg.duration_s or 0,
                geometry=leg.geometry,
            )
            for leg in all_legs
            if leg.origin_end is not None
            and (stop_id := leg.to_stop_id if leg.origin_end == "start" else leg.from_stop_id)
            is not None
        ]
        if origin is not None
        else []
    )
    destination = (
        await db.get(Place, trip.destination_place_id)
        if trip.destination_place_id is not None
        else None
    )
    return SharedTripOut(
        trip=SharedTripInfo(
            title=trip.title,
            start_date=trip.start_date,
            end_date=trip.end_date,
            travel_style=trip.travel_style,
            destination=(
                SharedDestination(
                    name=destination.name,
                    longitude=destination.location[0],
                    latitude=destination.location[1],
                    bbox=destination.bbox,
                )
                if destination is not None and destination.deleted_at is None
                else None
            ),
            origin=(
                SharedPlace(
                    name=origin.name, longitude=origin.location[0], latitude=origin.location[1]
                )
                if origin is not None
                else None
            ),
        ),
        stays=[
            SharedStay(
                position=stay.position,
                nights=stay.nights,
                place=SharedPlace(
                    name=place.name, longitude=place.location[0], latitude=place.location[1]
                ),
            )
            for stay, place in stays
        ],
        days=[
            SharedDay(
                position=day.position,
                date=(
                    trip.start_date + timedelta(days=day.position)
                    if trip.start_date is not None
                    else None
                ),
                stay_position=stay_position.get(day.stay_id) if day.stay_id is not None else None,
                title=day.title,
                lodging=(
                    SharedPlace(
                        name=lodging_place.name,
                        longitude=lodging_place.location[0],
                        latitude=lodging_place.location[1],
                    )
                    if day.lodging_id is not None
                    and (lodging_place := lodging_places.get(day.lodging_id)) is not None
                    else None
                ),
                stops=[
                    SharedStop(
                        id=stop.id,
                        position=stop.position,
                        kind=stop.kind,
                        planned_arrival=stop.planned_arrival,
                        planned_departure=stop.planned_departure,
                        duration_minutes=stop.duration_minutes,
                        place=SharedPlace(
                            name=place.name,
                            longitude=place.location[0],
                            latitude=place.location[1],
                        ),
                    )
                    for stop, place in stops
                ],
            )
            for day, stops in itinerary
        ],
        legs=[
            SharedLeg(
                from_stop_id=leg.from_stop_id,
                to_stop_id=leg.to_stop_id,
                mode=leg.mode or "drive",
                distance_m=leg.distance_m or 0,
                duration_s=leg.duration_s or 0,
                geometry=leg.geometry,
            )
            for leg in computed
        ],
        origin_legs=origin_legs,
    )


async def _place_for_copy(db: AsyncSession, place: Place) -> uuid.UUID:
    """Shared-cache places are reused; a user-created place is cloned so the copy never
    references the owner's row. Only what the public view shows (name, coordinates) plus
    the non-null basics (country, timezone), category and the geocoder bbox (city framing and
    search bias); address, opening hours and price hints stay behind."""
    if place.external_ref is not None:
        return place.id
    clone = Place(
        name=place.name,
        location=place.location,
        country_code=place.country_code,
        timezone=place.timezone,
        category=place.category,
    )
    clone.bbox = place.bbox
    db.add(clone)
    await db.flush()
    return clone.id


async def copy_trip(
    db: AsyncSession, user: User, routing: Router, token: str, start_date: date
) -> TripOut:
    source, include_origin, include_wishlist = await resolve_link(db, token)
    itinerary = await _live_itinerary(db, source.id)
    if source.start_date is not None and source.end_date is not None:
        span = source.end_date - source.start_date
    else:
        span = timedelta(days=max(len(itinerary) - 1, 0))

    trip = Trip(
        title=source.title,
        start_date=start_date,
        end_date=start_date + span,
        travel_style=source.travel_style,
        vehicle_profile=source.vehicle_profile,
        max_drive_minutes_per_day=source.max_drive_minutes_per_day,
        vehicle_height_m=source.vehicle_height_m,
        vehicle_width_m=source.vehicle_width_m,
        vehicle_length_m=source.vehicle_length_m,
        vehicle_weight_t=source.vehicle_weight_t,
        ev_range_km=source.ev_range_km,
        currency=user.home_currency,
    )
    try:
        source_destination = (
            await db.get(Place, source.destination_place_id)
            if source.destination_place_id is not None
            else None
        )
        place_map: dict[uuid.UUID, uuid.UUID] = {}
        if source_destination is not None and source_destination.deleted_at is None:
            # Shared with the stops below, so a stop and the destination use one clone.
            place_map[source_destination.id] = await _place_for_copy(db, source_destination)
            trip.destination_place_id = place_map[source_destination.id]
        source_origin = (
            await db.get(Place, source.origin_place_id)
            if include_origin and source.origin_place_id is not None
            else None
        )
        if source_origin is not None and source_origin.deleted_at is None:
            if source_origin.id not in place_map:
                place_map[source_origin.id] = await _place_for_copy(db, source_origin)
            trip.origin_place_id = place_map[source_origin.id]
        db.add(trip)
        await db.flush()
        db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
        await db.flush()
        access = TripAccess(trip=trip, user=user, role="owner")
        stay_map: dict[uuid.UUID, uuid.UUID] = {}
        source_stays = await db.scalars(
            select(Stay)
            .where(Stay.trip_id == source.id, Stay.deleted_at.is_(None))
            .order_by(Stay.position)
        )
        for stay in source_stays:
            stay_place = await db.get(Place, stay.place_id)
            if stay_place is None or stay_place.deleted_at is not None:
                continue
            if stay_place.id not in place_map:
                place_map[stay_place.id] = await _place_for_copy(db, stay_place)
            new_stay = Stay(
                trip_id=trip.id,
                place_id=place_map[stay_place.id],
                position=stay.position,
                nights=stay.nights,
            )
            db.add(new_stay)
            await db.flush()
            stay_map[stay.id] = new_stay.id
        lodging_map: dict[uuid.UUID, uuid.UUID] = {}
        source_lodgings = await db.scalars(
            select(Lodging)
            .where(Lodging.trip_id == source.id, Lodging.deleted_at.is_(None))
            .order_by(Lodging.created_at, Lodging.id)
        )
        for lodging in source_lodgings:
            lodging_place = await db.get(Place, lodging.place_id)
            if lodging_place is None or lodging_place.deleted_at is not None:
                continue
            if lodging_place.id not in place_map:
                place_map[lodging_place.id] = await _place_for_copy(db, lodging_place)
            new_lodging = Lodging(
                trip_id=trip.id, place_id=place_map[lodging_place.id]
            )  # never the notes (door codes, contacts) or the booking
            db.add(new_lodging)
            await db.flush()
            lodging_map[lodging.id] = new_lodging.id
        for day, stops in itinerary:
            new_day = await itinerary_service.create_day(
                db,
                access,
                None,
                DayCreate(
                    title=day.title, stay_id=stay_map.get(day.stay_id) if day.stay_id else None
                ),
                commit=False,
            )
            new_ids: dict[uuid.UUID, uuid.UUID] = {}
            for stop, place in stops:
                if place.id not in place_map:
                    place_map[place.id] = await _place_for_copy(db, place)
                created = await itinerary_service.create_stop(
                    db,
                    access,
                    None,
                    new_day.id,
                    StopCreate(
                        place_id=place_map[place.id],
                        kind=cast(StopKind, stop.kind),
                        planned_arrival=stop.planned_arrival,
                        planned_departure=stop.planned_departure,
                        duration_minutes=stop.duration_minutes,
                    ),
                    commit=False,
                )
                new_ids[stop.id] = created.id
            if day.lodging_id in lodging_map:
                await itinerary_service.update_day(
                    db,
                    access,
                    None,
                    new_day.id,
                    DayUpdate(lodging_id=lodging_map[day.lodging_id]),
                    commit=False,
                )
            if day.overnight_stop_id in new_ids:
                await itinerary_service.update_day(
                    db,
                    access,
                    None,
                    new_day.id,
                    DayUpdate(overnight_stop_id=new_ids[day.overnight_stop_id]),
                    commit=False,
                )
        if include_wishlist:
            wishlist_rows = await db.execute(
                select(WishlistItem, Place)
                .join(Place, Place.id == WishlistItem.place_id)
                .where(
                    WishlistItem.trip_id == source.id,
                    WishlistItem.deleted_at.is_(None),
                    Place.deleted_at.is_(None),
                )
                .order_by(WishlistItem.position)
            )
            for position, (item, item_place) in enumerate(wishlist_rows.all()):
                if item_place.id not in place_map:
                    place_map[item_place.id] = await _place_for_copy(db, item_place)
                db.add(
                    WishlistItem(
                        trip_id=trip.id,
                        place_id=place_map[item_place.id],
                        note=item.note,
                        category=item.category,
                        added_by_user_id=user.id,  # never the source author
                        position=position,
                    )
                )
            await db.flush()
        pairs = await legs.consecutive_pairs(db, trip.id)
        pairs += await legs.origin_pairs(db, trip)
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    try:
        await legs.compute(db, trip, routing, pairs)
    except Exception as exc:  # derived data; the copy is already saved
        logger.warning("Leg routing after trip copy failed: %s", type(exc).__name__)
    return await _out(db, trip, "owner")
