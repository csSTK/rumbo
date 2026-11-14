"""Sweep of unreferenced document/attachment blobs (rumbo-zmi.57)."""

import os
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.bookings.models import Booking, InboundEmail
from rumbo.common.storage import FileStorage
from rumbo.documents.models import Document
from rumbo.jobs.registry import JOBS
from rumbo.jobs.storage_orphan_sweep import JOB, sweep_storage_orphans
from rumbo.journal.models import JournalPhoto
from rumbo.trips.models import Day, Trip
from tests.bookings.conftest import make_inbox_user

NOW = datetime(2026, 12, 15, 12, tzinfo=UTC)


@pytest.fixture(autouse=True)
def setup(
    monkeypatch: pytest.MonkeyPatch,
    storage: FileStorage,
    maker: async_sessionmaker[AsyncSession],
) -> None:
    monkeypatch.setattr("rumbo.jobs.storage_orphan_sweep.get_sessionmaker", lambda: maker)
    monkeypatch.setattr("rumbo.jobs.storage_orphan_sweep.get_storage", lambda: storage)


def age(storage: FileStorage, key: str, by: timedelta) -> None:
    stamp = (NOW - by).timestamp()
    os.utime(storage._path(key), (stamp, stamp))  # noqa: SLF001


async def run(maker: async_sessionmaker[AsyncSession]) -> int:
    async with maker() as s:
        return await sweep_storage_orphans(s, NOW)


def test_job_registered_daily() -> None:
    assert JOB.name == "storage_orphan_sweep"
    assert JOB.interval_seconds == 24 * 60 * 60
    assert "storage_orphan_sweep" in {j.name for j in JOBS}


async def test_old_orphan_removed_young_orphan_kept(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    old = await storage.put(b"x")
    young = await storage.put(b"y")
    age(storage, old, timedelta(days=2))
    age(storage, young, timedelta(minutes=5))
    assert await run(maker) == 1
    assert [k for k, _ in await storage.list_blobs()] == [young]


async def test_referenced_blobs_kept(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    user = await make_inbox_user(maker)
    doc_key = await storage.put(b"d")
    att_key = await storage.put(b"a")
    async with maker() as s:
        s.add(
            Document(
                user_id=user.id,
                kind="passport",
                title="p",
                storage_key=doc_key,
                content_type="application/pdf",
                size=1,
            )
        )
        trip = Trip(title="t", travel_style="road_trip")
        s.add(trip)
        await s.flush()
        s.add(Booking(trip_id=trip.id, type="other", attachment_key=att_key))
        await s.commit()
    for k in (doc_key, att_key):
        age(storage, k, timedelta(days=30))
    try:
        assert await run(maker) == 0
        assert {k for k, _ in await storage.list_blobs()} == {doc_key, att_key}
    finally:
        async with maker() as s:
            for row in await s.scalars(select(Booking).where(Booking.attachment_key == att_key)):
                trip = await s.get(Trip, row.trip_id)
                await s.delete(row)
                if trip:
                    await s.delete(trip)
            await s.commit()


async def test_inbound_mail_dir_is_not_swept(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    inbound = FileStorage(storage._root / "inbound_mail")  # noqa: SLF001
    key = await inbound.put(b"raw")
    stamp = (NOW - timedelta(days=9)).timestamp()
    os.utime(inbound._path(key), (stamp, stamp))  # noqa: SLF001
    await run(maker)
    assert [k for k, _ in await inbound.list_blobs()] == [key]


async def test_missing_storage_dir_is_fine(maker: async_sessionmaker[AsyncSession]) -> None:
    assert await run(maker) == 0


async def test_soft_deleted_booking_attachment_kept(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    key = await storage.put(b"a")
    age(storage, key, timedelta(days=30))
    async with maker() as s:
        trip = Trip(title="t", travel_style="road_trip")
        s.add(trip)
        await s.flush()
        s.add(Booking(trip_id=trip.id, type="other", attachment_key=key, deleted_at=NOW))
        await s.commit()
        trip_id = trip.id
    try:
        assert await run(maker) == 0
        assert [k for k, _ in await storage.list_blobs()] == [key]
    finally:
        async with maker() as s:
            trip = await s.get(Trip, trip_id)
            if trip:
                await s.delete(trip)
            await s.commit()


async def test_legacy_root_raw_mail_blob_kept(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    user = await make_inbox_user(maker)
    key = await storage.put(b"raw")
    age(storage, key, timedelta(days=30))
    async with maker() as s:
        s.add(
            InboundEmail(
                user_id=user.id,
                message_id="<legacy@x>",
                received_at=NOW,
                raw_object_key=key,
                status="parsed",
                subject="B",
                created_at=NOW,
            )
        )
        await s.commit()
    assert await run(maker) == 0
    assert [k for k, _ in await storage.list_blobs()] == [key]


async def test_symlinked_shard_is_not_listed(storage: FileStorage, tmp_path) -> None:  # type: ignore[no-untyped-def]
    outside = tmp_path / "outside"
    shard = outside / "ab"
    shard.mkdir(parents=True)
    key = "ab" + "0" * 30
    (shard / key).write_bytes(b"x")
    storage._root.mkdir(parents=True, exist_ok=True)  # noqa: SLF001
    (storage._root / "ab").symlink_to(shard, target_is_directory=True)  # noqa: SLF001
    assert await storage.list_blobs() == []


async def test_journal_photo_and_thumb_kept(
    maker: async_sessionmaker[AsyncSession], storage: FileStorage
) -> None:
    photo_key = await storage.put(b"p")
    thumb_key = await storage.put(b"t")
    for k in (photo_key, thumb_key):
        age(storage, k, timedelta(days=30))
    async with maker() as s:
        trip = Trip(title="t", travel_style="road_trip")
        s.add(trip)
        await s.flush()
        day = Day(trip_id=trip.id, position=0)
        s.add(day)
        await s.flush()
        s.add(
            JournalPhoto(
                day_id=day.id,
                storage_key=photo_key,
                thumb_key=thumb_key,
                width=1,
                height=1,
                content_type="image/jpeg",
            )
        )
        await s.commit()
        trip_id = trip.id
    try:
        assert await run(maker) == 0
        assert {k for k, _ in await storage.list_blobs()} == {photo_key, thumb_key}
    finally:
        async with maker() as s:
            trip = await s.get(Trip, trip_id)
            if trip:
                await s.delete(trip)
            await s.commit()
