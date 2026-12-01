"""Two real connections uploading to the same booking at once."""

import asyncio
import uuid
from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.auth.models import User
from rumbo.bookings import service
from rumbo.bookings.models import Booking
from rumbo.common.storage import FileStorage
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Trip, TripMember
from tests.bookings.conftest import PDF, PNG


@pytest.fixture
async def committed(
    database_url: str,
) -> AsyncIterator[tuple[Any, uuid.UUID, uuid.UUID, uuid.UUID]]:
    engine = create_async_engine(database_url, poolclass=NullPool)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    user_id, trip_id, booking_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    async with maker() as s:
        s.add(User(id=user_id, email=f"{user_id}@example.com"))
        await s.flush()
        s.add(Trip(id=trip_id, title="T", travel_style="road_trip"))
        await s.flush()
        s.add(TripMember(trip_id=trip_id, user_id=user_id, role="owner"))
        s.add(Booking(id=booking_id, trip_id=trip_id, type="train"))
        await s.commit()
    try:
        yield maker, trip_id, booking_id, user_id
    finally:
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id == trip_id))
            await s.execute(delete(User).where(User.id == user_id))
            await s.commit()
        await engine.dispose()


def _file_names(root: Path) -> list[str]:
    return [p.name for p in root.rglob("*") if p.is_file()]


async def test_concurrent_uploads_leave_exactly_one_file(committed: Any, tmp_path: Path) -> None:
    maker, trip_id, booking_id, user_id = committed
    storage = FileStorage(tmp_path / "att")

    async def upload(data: bytes, ctype: str) -> None:
        async with maker() as db:
            trip = await db.get(Trip, trip_id)
            assert trip is not None
            user = await db.get(User, user_id)
            assert user is not None
            access = TripAccess(trip=trip, user=user, role="owner")
            await service.set_attachment(
                db, storage, access, booking_id, data, ctype, max_bytes=10_000, quota_bytes=10**9
            )

    await asyncio.gather(upload(PDF, "application/pdf"), upload(PNG, "image/png"))
    async with maker() as s:
        booking = await s.get(Booking, booking_id)
        assert booking is not None and booking.attachment_key is not None
        assert booking.version == 3
        files = _file_names(tmp_path)
        assert files == [booking.attachment_key]
