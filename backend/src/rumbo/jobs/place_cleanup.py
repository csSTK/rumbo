"""Daily job that deletes user-created places nothing references any more.

Clients can create shared places through sync (`external_ref IS NULL`); one that is never used by
a stop, stay, lodging, booking, poll option, wishlist item, trip destination or trip origin
would otherwise stay forever. The grace period lets an offline client push the stop that uses
a place after the place itself.
"""

from datetime import datetime, timedelta

from sqlalchemy import delete, exists, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking
from rumbo.jobs.runner import Job
from rumbo.polls.models import PollOption
from rumbo.trips.models import Lodging, Place, Stay, Stop, Trip
from rumbo.wishlist.models import WishlistItem

PLACE_GRACE_DAYS = 7
INTERVAL_SECONDS = 24 * 60 * 60


async def purge_orphan_places(session: AsyncSession, now: datetime) -> int:
    """Hard-delete user-created places older than the grace period that no stop, lodging
    (soft-deleted ones included: their foreign key still points here), booking, poll option,
    wishlist item (soft-deleted ones included), trip destination or trip origin references."""
    cutoff = now - timedelta(days=PLACE_GRACE_DAYS)
    used = (
        exists().where(Stop.place_id == Place.id)
        | exists().where(Stay.place_id == Place.id)
        | exists().where(Lodging.place_id == Place.id)
        | exists().where(Booking.start_place_id == Place.id)
        | exists().where(Booking.end_place_id == Place.id)
        | exists().where(PollOption.place_id == Place.id)
        | exists().where(Trip.destination_place_id == Place.id)
        | exists().where(Trip.origin_place_id == Place.id)
        | exists().where(WishlistItem.place_id == Place.id)
    )
    orphans = select(Place.id).where(Place.external_ref.is_(None), Place.created_at < cutoff, ~used)
    result = await session.execute(delete(Place).where(Place.id.in_(orphans)))
    return int(result.rowcount)  # type: ignore[attr-defined]


JOB = Job(name="place_cleanup", func=purge_orphan_places, interval_seconds=INTERVAL_SECONDS)
