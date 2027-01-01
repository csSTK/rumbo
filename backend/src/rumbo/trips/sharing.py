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

from fastapi import HTTPException, status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import hash_token
from rumbo.integrations.routing import Router
from rumbo.pois.place_names import place_name
from rumbo.trips import legs
from rumbo.trips.access import TripAccess
from rumbo.trips.clone import compute_clone_legs, create_trip_from_snapshot
from rumbo.trips.models import Lodging, Place, Trip, TripShareLink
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
from rumbo.trips.snapshot import build_snapshot, live_itinerary, live_stays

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


async def _live_lodging_places(db: AsyncSession, trip_id: uuid.UUID) -> dict[uuid.UUID, Place]:
    """Live lodging id -> its place. Notes and booking stay behind."""
    rows = await db.execute(
        select(Lodging.id, Place)
        .join(Place, Place.id == Lodging.place_id)
        .where(Lodging.trip_id == trip_id, Lodging.deleted_at.is_(None))
    )
    return {lodging_id: place for lodging_id, place in rows.all()}


async def shared_view(db: AsyncSession, trip: Trip, include_origin: bool = False) -> SharedTripOut:
    itinerary = await live_itinerary(db, trip.id)
    lodging_places = await _live_lodging_places(db, trip.id)
    stays = await live_stays(db, trip.id)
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
                    name=place_name(destination),
                    longitude=destination.location[0],
                    latitude=destination.location[1],
                    bbox=destination.bbox,
                )
                if destination is not None and destination.deleted_at is None
                else None
            ),
            origin=(
                SharedPlace(
                    name=place_name(origin),
                    longitude=origin.location[0],
                    latitude=origin.location[1],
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
                    name=place_name(place), longitude=place.location[0], latitude=place.location[1]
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
                        name=place_name(lodging_place),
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
                            name=place_name(place),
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


async def copy_trip(
    db: AsyncSession, user: User, routing: Router, token: str, start_date: date
) -> TripOut:
    """Copy what the public view shows into a new trip owned by the caller: the 'public'
    snapshot of the source through the clone service. The copy spans as many days as the
    source dates (else its day count)."""
    source, include_origin, include_wishlist = await resolve_link(db, token)
    snapshot = await build_snapshot(
        db, source, "public", include_origin=include_origin, include_wishlist=include_wishlist
    )
    span = (
        source.end_date - source.start_date
        if source.start_date is not None and source.end_date is not None
        else None
    )
    trip, pairs = await create_trip_from_snapshot(
        db, user, snapshot, source.title, start_date, span=span
    )
    await compute_clone_legs(db, trip, routing, pairs)
    return await _out(db, trip, "owner")
