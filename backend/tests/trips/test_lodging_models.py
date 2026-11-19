import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking
from rumbo.trips.models import Day, Lodging
from tests.helpers.db import _place, _trip


async def _booking(db: AsyncSession, trip_id: uuid.UUID) -> Booking:
    booking = Booking(trip_id=trip_id, type="accommodation")
    db.add(booking)
    await db.flush()
    return booking


async def test_lodging_defaults_without_booking(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    lodging = Lodging(trip_id=trip.id, place_id=place.id)
    db_session.add(lodging)
    await db_session.flush()
    assert lodging.booking_id is None
    assert lodging.notes is None
    assert lodging.version == 1
    assert lodging.deleted_at is None
    assert lodging.created_at is not None and lodging.updated_at is not None


async def test_lodging_saved_with_booking_and_notes(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    booking = await _booking(db_session, trip.id)
    lodging = Lodging(
        trip_id=trip.id, place_id=place.id, booking_id=booking.id, notes="Ring at the bell"
    )
    db_session.add(lodging)
    await db_session.flush()
    await db_session.refresh(lodging)
    assert lodging.booking_id == booking.id
    assert lodging.notes == "Ring at the bell"


async def test_lodging_requires_existing_place(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    db_session.add(Lodging(trip_id=trip.id, place_id=uuid.uuid4()))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_place_referenced_by_lodging_cannot_be_deleted(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    db_session.add(Lodging(trip_id=trip.id, place_id=place.id))
    await db_session.flush()
    with pytest.raises(IntegrityError):
        await db_session.execute(text("DELETE FROM places WHERE id = :id"), {"id": place.id})


async def test_deleting_lodging_sets_day_lodging_id_null(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    lodging = Lodging(trip_id=trip.id, place_id=place.id)
    db_session.add(lodging)
    await db_session.flush()
    day = Day(trip_id=trip.id, position=0, lodging_id=lodging.id)
    db_session.add(day)
    await db_session.flush()
    await db_session.execute(text("DELETE FROM lodgings WHERE id = :id"), {"id": lodging.id})
    await db_session.refresh(day)
    assert day.lodging_id is None


async def test_deleting_booking_sets_lodging_booking_id_null(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    booking = await _booking(db_session, trip.id)
    lodging = Lodging(trip_id=trip.id, place_id=place.id, booking_id=booking.id)
    db_session.add(lodging)
    await db_session.flush()
    await db_session.execute(text("DELETE FROM bookings WHERE id = :id"), {"id": booking.id})
    await db_session.refresh(lodging)
    assert lodging.booking_id is None


async def test_deleting_trip_cascades_to_lodgings(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    db_session.add(Lodging(trip_id=trip.id, place_id=place.id))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM trips WHERE id = :id"), {"id": trip.id})
    assert (await db_session.execute(text("SELECT count(*) FROM lodgings"))).scalar_one() == 0


async def test_day_lodging_id_is_optional(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    assert day.lodging_id is None


async def test_soft_deleted_lodging_keeps_its_row(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    lodging = Lodging(trip_id=trip.id, place_id=place.id)
    db_session.add(lodging)
    await db_session.flush()
    lodging.deleted_at = datetime.now(UTC)
    await db_session.flush()
    assert (await db_session.execute(text("SELECT count(*) FROM lodgings"))).scalar_one() == 1
