"""Which places a trip may reference. One rule, one deliberate exception.

A place is usable by a trip (`usable_in_trip`) when it is shared cache (`external_ref` set, usable
by any trip) or user-created and referenced by this trip through a live stop, stay, lodging,
wishlist item or the trip destination. Private places of other trips, unused private places, places
used only by deleted records, and deleted places are not usable.

The exception is `stop_place_allowed` (stops only): an unused private place is also allowed, since
a stop is where a new private place first enters a trip.
"""

import uuid

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Day, Lodging, Place, Stay, Stop, Trip
from rumbo.wishlist.models import WishlistItem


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


async def _place_and_referencing_trips(
    db: AsyncSession, place_id: uuid.UUID
) -> tuple[Place | None, set[uuid.UUID]]:
    """The live place (None if missing or deleted) and the trips referencing it."""
    place = await db.get(Place, place_id)
    if place is None or place.deleted_at is not None:
        return None, set()
    if place.external_ref is not None:
        return place, set()
    return place, await _referencing_trips(db, place_id)


async def usable_in_trip(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> bool:
    """Strict rule: shared cache, or a private place this trip already references.

    Used wherever a place is attached to a trip record that is not the way a place first enters
    a trip: destination, origin, stays, lodgings, bookings, polls, wishlist, assistant and draft
    proposals. An unused private place and one only another trip references are refused.
    """
    place, trips = await _place_and_referencing_trips(db, place_id)
    if place is None:
        return False
    return place.external_ref is not None or trip_id in trips


async def stop_place_allowed(db: AsyncSession, trip_id: uuid.UUID, place_id: uuid.UUID) -> bool:
    """Stop rule: the strict rule, plus a private place nothing references yet.

    Stops are where a freshly created private place first enters a trip (create the place, then
    the stop), so the one deliberate difference is that an unreferenced private place is allowed.
    A private place that only another trip references is still refused (a stop must not expose
    another trip's place).
    """
    place, trips = await _place_and_referencing_trips(db, place_id)
    if place is None:
        return False
    return place.external_ref is not None or not trips or trip_id in trips
