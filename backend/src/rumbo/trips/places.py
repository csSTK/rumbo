"""Which places a trip may reference. Shared by bookings and polls.

A place is usable by a trip when it is shared cache (`external_ref` set, usable by any trip) or
user-created and used by a live stop, lodging or wishlist item of that
trip. Private places of other trips, places used only by deleted stops, and deleted places are not
usable.
"""

import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Day, Lodging, Place, Stay, Stop, Trip
from rumbo.wishlist.models import WishlistItem


async def usable_in_trip(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> bool:
    place = await db.get(Place, place_id)
    if place is None or place.deleted_at is not None:
        return False
    if place.external_ref is not None:
        return True
    found = await db.scalar(
        select(Stop.id)
        .join(Day, Day.id == Stop.day_id)
        .where(
            Stop.place_id == place_id,
            Day.trip_id == trip_id,
            Stop.deleted_at.is_(None),
            Day.deleted_at.is_(None),
        )
        .limit(1)
    )
    if found is not None:
        return True
    lodging = await db.scalar(
        select(Lodging.id)
        .where(
            Lodging.place_id == place_id,
            Lodging.trip_id == trip_id,
            Lodging.deleted_at.is_(None),
        )
        .limit(1)
    )
    if lodging is not None:
        return True
    wished = await db.scalar(
        select(WishlistItem.id)
        .where(
            WishlistItem.place_id == place_id,
            WishlistItem.trip_id == trip_id,
            WishlistItem.deleted_at.is_(None),
        )
        .limit(1)
    )
    return wished is not None


async def _referencing_trips(db: AsyncSession, place_id: uuid.UUID) -> set[uuid.UUID]:
    """Trips with a live stop, stay, lodging, wishlist item or destination at this place."""
    via_stops = select(Day.trip_id).join(Stop, Stop.day_id == Day.id)
    via_stops = via_stops.where(
        Stop.place_id == place_id, Stop.deleted_at.is_(None), Day.deleted_at.is_(None)
    )
    via_stays = select(Stay.trip_id).where(Stay.place_id == place_id, Stay.deleted_at.is_(None))
    via_lodgings = select(Lodging.trip_id).where(
        Lodging.place_id == place_id, Lodging.deleted_at.is_(None)
    )
    via_wishlist = select(WishlistItem.trip_id).where(
        WishlistItem.place_id == place_id, WishlistItem.deleted_at.is_(None)
    )
    via_dest = select(Trip.id).where(
        Trip.destination_place_id == place_id, Trip.deleted_at.is_(None)
    )
    found: set[uuid.UUID] = set()
    for query in (via_stops, via_stays, via_lodgings, via_dest, via_wishlist):
        found.update((await db.scalars(query)).all())
    return found


async def stop_place_allowed(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> bool:
    """A stop may use a shared-cache place, a place this trip already uses (live stop, stay or
    destination) or a private place nothing references yet. A private place that only another
    trip references is refused (a stop must not expose another trip's place).
    """
    place = await db.get(Place, place_id)
    if place is None or place.deleted_at is not None:
        return False
    if place.external_ref is not None:
        return True
    trips = await _referencing_trips(db, place_id)
    return not trips or trip_id in trips
