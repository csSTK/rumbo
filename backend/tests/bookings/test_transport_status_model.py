import uuid
from datetime import UTC, date, datetime

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import (
    TRANSPORT_PROVIDERS,
    TRANSPORT_STATUSES,
    Booking,
    TransportStatus,
)
from rumbo.trips.models import Trip

FETCHED = datetime(2027, 5, 1, 9, 0, tzinfo=UTC)


async def _trip(db: AsyncSession) -> Trip:
    trip = Trip(title="Italy", travel_style="city_trip")
    db.add(trip)
    await db.flush()
    return trip


async def _booking(db: AsyncSession, trip: Trip) -> Booking:
    booking = Booking(trip_id=trip.id, type="train")
    db.add(booking)
    await db.flush()
    return booking


def _status(booking: Booking, trip: Trip, **extra: object) -> TransportStatus:
    fields: dict[str, object] = {
        "booking_id": booking.id,
        "trip_id": trip.id,
        "service_date": date(2027, 5, 1),
        "status": "scheduled",
        "provider": "db",
        "fetched_at": FETCHED,
        **extra,
    }
    return TransportStatus(**fields)


async def _flush_fails(db: AsyncSession, row: TransportStatus) -> None:
    with pytest.raises(IntegrityError):
        async with db.begin_nested():
            db.add(row)
            await db.flush()


async def test_defaults_and_roundtrip(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    booking = await _booking(db_session, trip)
    row = _status(
        booking,
        trip,
        carrier_code="DB",
        service_number="ICE 578",
        status="delayed",
        scheduled_departure=datetime(2027, 5, 1, 9, 0, tzinfo=UTC),
        scheduled_arrival=datetime(2027, 5, 1, 12, 0, tzinfo=UTC),
        expected_arrival=datetime(2027, 5, 1, 12, 50, tzinfo=UTC),
        departure_platform="7",
        delay_minutes=50,
    )
    db_session.add(row)
    await db_session.flush()
    row_id = row.id

    assert row.version == 1 and row.deleted_at is None
    assert row.notified_status is None and row.notified_delay_minutes is None
    db_session.expunge(row)
    loaded = await db_session.get(TransportStatus, row_id)
    assert loaded is not None
    assert loaded.service_number == "ICE 578"
    assert loaded.status == "delayed"
    assert loaded.delay_minutes == 50
    assert loaded.expected_departure is None
    assert loaded.arrival_platform is None


async def test_only_required_columns_needed(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    booking = await _booking(db_session, trip)
    row = _status(booking, trip, provider="sbb", status="unknown")
    db_session.add(row)
    await db_session.flush()
    assert row.carrier_code is None and row.service_number is None
    assert row.scheduled_departure is None and row.expected_departure is None
    assert row.departure_platform is None and row.delay_minutes is None


async def test_one_row_per_booking(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    booking = await _booking(db_session, trip)
    db_session.add(_status(booking, trip))
    await db_session.flush()
    await _flush_fails(db_session, _status(booking, trip, status="cancelled"))


async def test_every_known_status_accepted(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    assert TRANSPORT_STATUSES == (
        "scheduled",
        "on_time",
        "delayed",
        "cancelled",
        "departed",
        "arrived",
        "diverted",
        "unknown",
    )
    for value in TRANSPORT_STATUSES:
        booking = await _booking(db_session, trip)
        db_session.add(_status(booking, trip, status=value))
        await db_session.flush()


async def test_unknown_status_rejected(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    booking = await _booking(db_session, trip)
    await _flush_fails(db_session, _status(booking, trip, status="boarding"))


async def test_unknown_provider_rejected(db_session: AsyncSession) -> None:
    assert TRANSPORT_PROVIDERS == ("db", "sbb")
    trip = await _trip(db_session)
    booking = await _booking(db_session, trip)
    await _flush_fails(db_session, _status(booking, trip, provider="ryanair"))


async def test_dangling_booking_and_trip_rejected(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    booking = await _booking(db_session, trip)
    await _flush_fails(
        db_session,
        TransportStatus(
            booking_id=uuid.uuid4(),
            trip_id=trip.id,
            service_date=date(2027, 5, 1),
            status="scheduled",
            provider="db",
            fetched_at=FETCHED,
        ),
    )
    await _flush_fails(
        db_session,
        TransportStatus(
            booking_id=booking.id,
            trip_id=uuid.uuid4(),
            service_date=date(2027, 5, 1),
            status="scheduled",
            provider="db",
            fetched_at=FETCHED,
        ),
    )


async def test_deleting_booking_removes_its_status(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    booking = await _booking(db_session, trip)
    row = _status(booking, trip)
    db_session.add(row)
    await db_session.flush()
    row_id = row.id

    await db_session.delete(booking)
    await db_session.flush()
    found = await db_session.execute(select(TransportStatus).where(TransportStatus.id == row_id))
    assert found.scalar_one_or_none() is None


async def test_deleting_trip_removes_its_status(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    booking = await _booking(db_session, trip)
    row = _status(booking, trip)
    db_session.add(row)
    await db_session.flush()
    row_id = row.id

    await db_session.delete(trip)
    await db_session.flush()
    found = await db_session.execute(select(TransportStatus).where(TransportStatus.id == row_id))
    assert found.scalar_one_or_none() is None


async def test_notified_state_roundtrip_and_version_bump(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    booking = await _booking(db_session, trip)
    row = _status(booking, trip, status="delayed", delay_minutes=50)
    db_session.add(row)
    await db_session.flush()

    row.status = "cancelled"
    row.notified_status = "delayed"
    row.notified_delay_minutes = 50
    await db_session.flush()
    assert row.version == 2
    assert row.notified_status == "delayed"
    assert row.notified_delay_minutes == 50
