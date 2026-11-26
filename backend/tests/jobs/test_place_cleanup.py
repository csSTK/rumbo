from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking
from rumbo.jobs.place_cleanup import JOB, PLACE_GRACE_DAYS, purge_orphan_places
from rumbo.jobs.registry import JOBS
from rumbo.polls.models import Poll, PollOption
from rumbo.trips.models import Day, Lodging, Place, Stay, Stop, Trip

NOW = datetime(2026, 11, 10, 12, tzinfo=UTC)
OLD = NOW - timedelta(days=PLACE_GRACE_DAYS + 1)


def _place(name: str, created_at: datetime = OLD, external_ref: str | None = None) -> Place:
    return Place(
        name=name,
        location=(1.0, 2.0),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=external_ref,
        created_at=created_at,
    )


async def test_only_old_unreferenced_user_places_are_purged(db_session: AsyncSession) -> None:
    orphan = _place("orphan")
    young = _place("young", created_at=NOW - timedelta(days=1))
    geocoded = _place("geocoded", external_ref="osm:node:1")
    used = _place("used")
    soft_deleted_stop = _place("soft-deleted stop")
    booked = _place("booked")
    booked_end = _place("booked end")
    polled = _place("polled")
    trip = Trip(title="Alps", travel_style="road_trip")
    db_session.add_all(
        [orphan, young, geocoded, used, soft_deleted_stop, booked, booked_end, polled, trip]
    )
    await db_session.flush()
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    poll = Poll(trip_id=trip.id, question="Where?")
    db_session.add(poll)
    await db_session.flush()
    db_session.add_all(
        [
            PollOption(poll_id=poll.id, place_id=polled.id),
            Booking(trip_id=trip.id, type="accommodation", end_place_id=booked_end.id),
            Stop(day_id=day.id, position=0, place_id=used.id),
            Stop(day_id=day.id, position=1, place_id=soft_deleted_stop.id, deleted_at=NOW),
            Booking(trip_id=trip.id, type="accommodation", start_place_id=booked.id),
        ]
    )
    await db_session.flush()

    assert await purge_orphan_places(db_session, NOW) == 1
    left = set(await db_session.scalars(select(Place.name)))
    assert left == {
        "young",
        "geocoded",
        "used",
        "soft-deleted stop",
        "booked",
        "booked end",
        "polled",
    }
    assert await purge_orphan_places(db_session, NOW) == 0  # idempotent


def test_job_is_registered() -> None:
    assert JOB in JOBS


async def test_place_used_as_trip_destination_is_kept(db_session: AsyncSession) -> None:
    destination = _place("destination", created_at=OLD)
    unused = _place("unused", created_at=OLD)
    db_session.add_all([destination, unused])
    await db_session.flush()
    db_session.add(
        Trip(title="Alps", travel_style="road_trip", destination_place_id=destination.id)
    )
    await db_session.flush()

    assert await purge_orphan_places(db_session, NOW) == 1
    assert set(await db_session.scalars(select(Place.name))) == {"destination"}


async def test_place_used_by_a_stay_is_kept(db_session: AsyncSession) -> None:
    live_stay_place = _place("live stay", created_at=OLD)
    soft_deleted_stay_place = _place("soft-deleted stay", created_at=OLD)
    unused = _place("unused", created_at=OLD)
    trip = Trip(title="Lisbon", travel_style="city_trip")
    db_session.add_all([live_stay_place, soft_deleted_stay_place, unused, trip])
    await db_session.flush()
    db_session.add_all(
        [
            Stay(trip_id=trip.id, place_id=live_stay_place.id, position=0, nights=2),
            Stay(
                trip_id=trip.id,
                place_id=soft_deleted_stay_place.id,
                position=1,
                nights=1,
                deleted_at=NOW,
            ),
        ]
    )
    await db_session.flush()

    assert await purge_orphan_places(db_session, NOW) == 1
    assert set(await db_session.scalars(select(Place.name))) == {"live stay", "soft-deleted stay"}


async def test_places_referenced_by_lodgings_are_kept(db_session: AsyncSession) -> None:
    live = _place("lodging live")
    gone = _place("lodging soft-deleted")
    orphan = _place("orphan")
    trip = Trip(title="Alps", travel_style="road_trip")
    db_session.add_all([live, gone, orphan, trip])
    await db_session.flush()
    db_session.add_all(
        [
            Lodging(trip_id=trip.id, place_id=live.id),
            Lodging(trip_id=trip.id, place_id=gone.id, deleted_at=NOW),
        ]
    )
    await db_session.flush()

    assert await purge_orphan_places(db_session, NOW) == 1
    left = set(await db_session.scalars(select(Place.name)))
    assert left == {"lodging live", "lodging soft-deleted"}


async def test_place_used_as_trip_origin_is_kept(db_session: AsyncSession) -> None:
    origin = _place("origin", created_at=OLD)
    unused = _place("unused", created_at=OLD)
    db_session.add_all([origin, unused])
    await db_session.flush()
    db_session.add(Trip(title="Alps", travel_style="road_trip", origin_place_id=origin.id))
    await db_session.flush()

    assert await purge_orphan_places(db_session, NOW) == 1
    assert set(await db_session.scalars(select(Place.name))) == {"origin"}


async def test_places_referenced_by_wishlist_items_are_kept(db_session: AsyncSession) -> None:
    from rumbo.wishlist.models import WishlistItem

    wished = _place("wished")
    deleted_item = _place("wished then deleted")
    orphan = _place("orphan")
    trip = Trip(title="Alps", travel_style="road_trip")
    db_session.add_all([wished, deleted_item, orphan, trip])
    await db_session.flush()
    db_session.add_all(
        [
            WishlistItem(trip_id=trip.id, place_id=wished.id, position=0),
            # soft-deleted rows still hold the foreign key
            WishlistItem(trip_id=trip.id, place_id=deleted_item.id, position=1, deleted_at=NOW),
        ]
    )
    await db_session.flush()

    assert await purge_orphan_places(db_session, NOW) == 1
    left = set(await db_session.scalars(select(Place.name)))
    assert left == {"wished", "wished then deleted"}
