"""Purge of attachment blobs of long soft-deleted bookings (rumbo-11y.26)."""

import uuid
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.bookings.models import Booking
from rumbo.common.storage import FileStorage
from rumbo.jobs.booking_attachment_purge import (
    JOB,
    RETENTION_DAYS,
    purge_booking_attachments,
)
from rumbo.jobs.registry import JOBS
from rumbo.journal.models import JournalPhoto
from rumbo.trips.models import Day, Trip

NOW = datetime(2026, 12, 15, 12, tzinfo=UTC)
DAY = timedelta(days=1)


CREATED_TRIPS: list[uuid.UUID] = []


@pytest.fixture(autouse=True)
async def setup(
    monkeypatch: pytest.MonkeyPatch,
    storage: FileStorage,
    maker: async_sessionmaker[AsyncSession],
) -> AsyncIterator[None]:
    monkeypatch.setattr("rumbo.jobs.booking_attachment_purge.get_sessionmaker", lambda: maker)
    monkeypatch.setattr("rumbo.jobs.booking_attachment_purge.get_storage", lambda: storage)
    CREATED_TRIPS.clear()
    try:
        yield
    finally:  # committed rows would leak into other tests; bookings cascade with their trip
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id.in_(CREATED_TRIPS)))
            await s.commit()
        CREATED_TRIPS.clear()


async def add_booking(
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    *,
    deleted_ago: timedelta | None,
    with_file: bool = True,
) -> tuple[uuid.UUID, str | None]:
    key = await storage.put(b"sealed") if with_file else None
    async with maker() as s:
        trip = Trip(title="t", travel_style="road_trip")
        s.add(trip)
        await s.flush()
        CREATED_TRIPS.append(trip.id)
        row = Booking(
            trip_id=trip.id,
            type="other",
            attachment_key=key,
            attachment_version=1 if key else 0,
            deleted_at=None if deleted_ago is None else NOW - deleted_ago,
        )
        s.add(row)
        await s.commit()
        return row.id, key


async def run(maker: async_sessionmaker[AsyncSession]) -> int:
    async with maker() as s:
        return await purge_booking_attachments(s, NOW)


def test_job_registered_daily() -> None:
    assert JOB.name == "booking_attachment_purge"
    assert JOB.interval_seconds == 24 * 60 * 60
    assert "booking_attachment_purge" in {j.name for j in JOBS}


async def test_old_deleted_booking_loses_blob_and_key(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    bid, key = await add_booking(maker, storage, deleted_ago=(RETENTION_DAYS + 1) * DAY)
    assert await run(maker) == 1
    assert key is not None
    assert key not in [k for k, _ in await storage.list_blobs()]
    async with maker() as s:
        row = await s.get(Booking, bid)
        assert row is not None
        assert row.attachment_key is None
        assert row.attachment_version == 2  # offline clients see the change
        assert row.version == 2
        assert row.deleted_at is not None  # tombstone stays


async def test_recently_deleted_and_live_bookings_keep_their_files(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    _, recent = await add_booking(maker, storage, deleted_ago=(RETENTION_DAYS - 1) * DAY)
    _, live = await add_booking(maker, storage, deleted_ago=None)
    assert await run(maker) == 0
    assert {recent, live} <= {k for k, _ in await storage.list_blobs()}


async def test_deleted_booking_without_file_is_ignored_and_rerun_is_idempotent(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    await add_booking(maker, storage, deleted_ago=60 * DAY, with_file=False)
    await add_booking(maker, storage, deleted_ago=60 * DAY)
    assert await run(maker) == 1
    assert await run(maker) == 0


async def test_storage_failure_keeps_key_cleared_and_blob_for_orphan_sweep(
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bid, key = await add_booking(maker, storage, deleted_ago=60 * DAY)

    async def boom(_key: str) -> None:
        raise OSError("disk")

    monkeypatch.setattr(storage, "delete", boom)
    assert await run(maker) == 1
    async with maker() as s:
        row = await s.get(Booking, bid)
        assert row is not None
        assert row.attachment_key is None
    assert key in [k for k, _ in await storage.list_blobs()]


async def add_trip_files(
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    *,
    deleted_ago: timedelta | None,
) -> tuple[uuid.UUID, uuid.UUID, list[str]]:
    keys = [await storage.put(b"x") for _ in range(3)]
    async with maker() as s:
        trip = Trip(
            title="t",
            travel_style="road_trip",
            deleted_at=None if deleted_ago is None else NOW - deleted_ago,
        )
        s.add(trip)
        await s.flush()
        CREATED_TRIPS.append(trip.id)
        day = Day(trip_id=trip.id, position=0)
        booking = Booking(  # the booking itself is live; only its trip is deleted
            trip_id=trip.id, type="other", attachment_key=keys[0], attachment_version=1
        )
        s.add_all([day, booking])
        await s.flush()
        photo = JournalPhoto(
            day_id=day.id,
            storage_key=keys[1],
            thumb_key=keys[2],
            width=1,
            height=1,
            content_type="image/jpeg",
            size=2,
        )
        s.add(photo)
        await s.commit()
        return booking.id, photo.id, keys


async def test_files_of_an_old_deleted_trip_are_erased(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    bid, pid, keys = await add_trip_files(maker, storage, deleted_ago=(RETENTION_DAYS + 1) * DAY)
    assert await run(maker) == 2  # one attachment, one photo
    assert not set(keys) & {k for k, _ in await storage.list_blobs()}
    async with maker() as s:
        booking = await s.get(Booking, bid)
        assert booking is not None
        assert booking.attachment_key is None
        assert booking.attachment_version == 2
        assert await s.get(JournalPhoto, pid) is None
    assert await run(maker) == 0


async def test_files_of_a_live_or_recently_deleted_trip_are_kept(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    _, pid1, k1 = await add_trip_files(maker, storage, deleted_ago=(RETENTION_DAYS - 1) * DAY)
    _, pid2, k2 = await add_trip_files(maker, storage, deleted_ago=None)
    assert await run(maker) == 0
    assert set(k1 + k2) <= {k for k, _ in await storage.list_blobs()}
    async with maker() as s:
        assert await s.get(JournalPhoto, pid1) is not None
        assert await s.get(JournalPhoto, pid2) is not None
