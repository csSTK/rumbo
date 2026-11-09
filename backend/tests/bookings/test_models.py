import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking
from rumbo.trips.models import Day, Place, Stop, Trip


async def _trip(db: AsyncSession) -> Trip:
    trip = Trip(title="Portugal", travel_style="road_trip")
    db.add(trip)
    await db.flush()
    return trip


async def _place(db: AsyncSession) -> Place:
    place = Place(name="Lisboa", location=(-9.1, 38.7), country_code="PT", timezone="Europe/Lisbon")
    db.add(place)
    await db.flush()
    return place


async def _flush_fails(db: AsyncSession, booking: Booking) -> None:
    with pytest.raises(IntegrityError):
        async with db.begin_nested():
            db.add(booking)
            await db.flush()


async def test_defaults_and_roundtrip(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    b = Booking(trip_id=trip.id, type="train", details={"seat": "61"})
    db_session.add(b)
    await db_session.flush()
    assert b.version == 1 and b.deleted_at is None
    assert b.source == "manual"
    assert b.inbound_email_id is None and b.attachment_key is None
    assert b.details == {"seat": "61"}


async def test_details_default_to_empty_object(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    b = Booking(trip_id=trip.id, type="other")
    db_session.add(b)
    await db_session.flush()
    assert b.details == {}


async def test_invalid_type_and_source_rejected(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    await _flush_fails(db_session, Booking(trip_id=trip.id, type="spaceship"))
    await _flush_fails(db_session, Booking(trip_id=trip.id, type="other", source="fax"))


async def test_price_and_currency_together(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    await _flush_fails(db_session, Booking(trip_id=trip.id, type="other", price_minor=100))
    await _flush_fails(db_session, Booking(trip_id=trip.id, type="other", currency="EUR"))
    await _flush_fails(
        db_session, Booking(trip_id=trip.id, type="other", price_minor=-1, currency="EUR")
    )
    ok = Booking(trip_id=trip.id, type="other", price_minor=1999, currency="EUR")
    db_session.add(ok)
    await db_session.flush()


async def test_ends_not_before_starts(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    start = datetime(2027, 5, 1, 12, tzinfo=UTC)
    await _flush_fails(
        db_session,
        Booking(trip_id=trip.id, type="train", starts_at=start, ends_at=start - timedelta(hours=1)),
    )
    db_session.add(Booking(trip_id=trip.id, type="train", starts_at=start, ends_at=start))
    db_session.add(Booking(trip_id=trip.id, type="train", ends_at=start))
    await db_session.flush()


async def test_stop_fk_set_null_and_trip_cascade(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    stop = Stop(day_id=day.id, position=0, place_id=place.id)
    db_session.add(stop)
    await db_session.flush()
    b = Booking(
        trip_id=trip.id,
        type="accommodation",
        stop_id=stop.id,
        start_place_id=place.id,
        end_place_id=place.id,
    )
    db_session.add(b)
    await db_session.flush()
    bid = b.id

    await db_session.delete(stop)
    await db_session.flush()
    await db_session.refresh(b)
    assert b.stop_id is None

    await db_session.delete(trip)
    await db_session.flush()
    db_session.expunge(b)
    assert await db_session.get(Booking, bid) is None


async def test_dangling_references_rejected(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    await _flush_fails(
        db_session, Booking(trip_id=trip.id, type="other", start_place_id=uuid.uuid4())
    )
    await _flush_fails(db_session, Booking(trip_id=uuid.uuid4(), type="other"))
