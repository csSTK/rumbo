"""Purge of raw inbound mails (rumbo-2m3.4): blobs older than the retention window and orphans."""

import asyncio
import logging
import os
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.bookings.models import InboundEmail
from rumbo.common.storage import FileStorage
from rumbo.config import Settings
from rumbo.jobs.inbound_mail_purge import JOB, purge_inbound_mail
from rumbo.jobs.registry import JOBS
from tests.bookings.conftest import make_inbox_user, stored_files

NOW = datetime(2026, 12, 15, 12, tzinfo=UTC)
DAY = timedelta(days=1)


@pytest.fixture
def setup(
    monkeypatch: pytest.MonkeyPatch,
    storage: FileStorage,
    maker: async_sessionmaker[AsyncSession],
    tmp_path: Path,
) -> None:
    monkeypatch.setenv("RUMBO_STORAGE_DIR", str(tmp_path / "docs"))
    settings = Settings()  # type: ignore[call-arg]
    monkeypatch.setattr("rumbo.jobs.inbound_mail_purge.get_settings", lambda: settings)
    monkeypatch.setattr("rumbo.jobs.inbound_mail_purge.get_sessionmaker", lambda: maker)
    monkeypatch.setattr("rumbo.jobs.inbound_mail_purge.get_storage", lambda s: storage)


async def add_mail(
    maker: async_sessionmaker[AsyncSession],
    storage: FileStorage,
    *,
    age: timedelta,
    status: str = "parsed",
) -> tuple[uuid.UUID, str]:
    user = await make_inbox_user(maker)
    key = await storage.put(b"sealed")
    async with maker() as s:
        row = InboundEmail(
            user_id=user.id,
            message_id=f"<{uuid.uuid4()}@x>",
            received_at=NOW - age,
            raw_object_key=key,
            status=status,
            subject="Booking",
            created_at=NOW - age,
        )
        s.add(row)
        await s.commit()
        return row.id, key


async def row_key(maker: async_sessionmaker[AsyncSession], rid: uuid.UUID) -> str | None:
    async with maker() as s:
        row = await s.get(InboundEmail, rid)
        assert row is not None, "metadata row must be kept"
        return row.raw_object_key


def age_file(storage: FileStorage, key: str, age: timedelta) -> None:
    path = storage._path(key)  # noqa: SLF001
    stamp = (NOW - age).timestamp()
    os.utime(path, (stamp, stamp))


def test_job_registered_daily() -> None:
    assert JOB.name == "inbound_mail_purge"
    assert JOB.interval_seconds == 24 * 60 * 60
    assert "inbound_mail_purge" in {j.name for j in JOBS}


def test_retention_setting_defaults_to_30_days(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("INBOUND_MAIL_RETENTION_DAYS", raising=False)
    assert Settings().inbound_mail_retention_days == 30  # type: ignore[call-arg]
    monkeypatch.setenv("INBOUND_MAIL_RETENTION_DAYS", "7")
    assert Settings().inbound_mail_retention_days == 7  # type: ignore[call-arg]


async def test_old_blobs_are_deleted_and_metadata_kept(setup, maker, storage) -> None:  # type: ignore[no-untyped-def]
    old, old_key = await add_mail(maker, storage, age=31 * DAY)
    failed, failed_key = await add_mail(maker, storage, age=40 * DAY, status="failed")
    await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    assert stored_files(storage) == []
    assert await row_key(maker, old) is None
    assert await row_key(maker, failed) is None
    async with maker() as s:
        row = await s.get(InboundEmail, old)
        assert row is not None and row.subject == "Booking" and row.status == "parsed"
    assert old_key != failed_key


async def test_newer_mails_are_kept(setup, maker, storage) -> None:  # type: ignore[no-untyped-def]
    young, key = await add_mail(maker, storage, age=29 * DAY)
    edge, edge_key = await add_mail(maker, storage, age=30 * DAY - timedelta(minutes=1))
    count = await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    assert count == 0
    assert await row_key(maker, young) == key
    assert await row_key(maker, edge) == edge_key
    assert len(stored_files(storage)) == 2


async def test_pending_mail_is_never_purged(setup, maker, storage) -> None:  # type: ignore[no-untyped-def]
    pending, key = await add_mail(maker, storage, age=90 * DAY, status="pending")
    await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    assert await row_key(maker, pending) == key


async def test_purge_is_idempotent(setup, maker, storage) -> None:  # type: ignore[no-untyped-def]
    await add_mail(maker, storage, age=31 * DAY)
    assert await purge_inbound_mail(None, NOW) == 1  # type: ignore[arg-type]
    assert await purge_inbound_mail(None, NOW) == 0  # type: ignore[arg-type]


async def test_missing_blob_still_clears_the_key(setup, maker, storage) -> None:  # type: ignore[no-untyped-def]
    rid, key = await add_mail(maker, storage, age=31 * DAY)
    await storage.delete(key)
    await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    assert await row_key(maker, rid) is None


async def test_storage_failure_on_one_row_does_not_block_others(  # type: ignore[no-untyped-def]
    setup, maker, storage, monkeypatch
) -> None:
    bad, bad_key = await add_mail(maker, storage, age=40 * DAY)
    good, _ = await add_mail(maker, storage, age=35 * DAY)
    real = storage.delete

    async def flaky(key: str) -> None:
        if key == bad_key:
            raise OSError("disk")
        await real(key)

    monkeypatch.setattr(storage, "delete", flaky)
    await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    assert await row_key(maker, good) is None
    # the failed one lost its key in the DB; its blob is now an orphan for the next sweep
    assert await row_key(maker, bad) is None
    assert len(stored_files(storage)) == 1


async def test_orphan_blobs_are_swept(setup, maker, storage) -> None:  # type: ignore[no-untyped-def]
    rid, kept = await add_mail(maker, storage, age=1 * DAY)
    orphan = await storage.put(b"left behind by a crash")
    age_file(storage, orphan, 2 * DAY)
    fresh = await storage.put(b"just written, row not committed yet")
    age_file(storage, fresh, timedelta(minutes=5))
    await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    remaining = {p.name for p in stored_files(storage)}
    assert orphan not in remaining
    assert fresh in remaining and kept in remaining
    assert await row_key(maker, rid) == kept


async def test_sweep_ignores_files_that_are_not_blob_keys(setup, maker, storage) -> None:  # type: ignore[no-untyped-def]
    (storage._root / "ab").mkdir(parents=True)  # noqa: SLF001
    stray = storage._root / "ab" / "notes.txt"  # noqa: SLF001
    stray.write_text("x")
    os.utime(stray, ((NOW - 5 * DAY).timestamp(),) * 2)
    await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    assert stray.exists()


async def test_purge_leaves_unrelated_rows_alone(setup, maker, storage) -> None:  # type: ignore[no-untyped-def]
    await add_mail(maker, storage, age=31 * DAY)
    async with maker() as s:
        assert len((await s.scalars(select(InboundEmail))).all()) == 1


async def test_row_made_pending_after_the_select_keeps_key_and_blob(  # type: ignore[no-untyped-def]
    setup, maker, storage, monkeypatch
) -> None:
    rid, key = await add_mail(maker, storage, age=40 * DAY, status="failed")
    calls = {"n": 0}

    class Racy:
        def __call__(self):  # type: ignore[no-untyped-def]
            calls["n"] += 1
            return self._ctx(calls["n"])

        @staticmethod
        def _ctx(n: int):  # type: ignore[no-untyped-def]
            class Ctx:
                async def __aenter__(self) -> AsyncSession:
                    self.s = maker()
                    return await self.s.__aenter__()

                async def __aexit__(self, *exc: object) -> None:
                    await self.s.__aexit__(*exc)
                    if n == 1:  # the select is done: a retry lands before the update
                        async with maker() as s:
                            row = await s.get(InboundEmail, rid)
                            assert row is not None
                            row.status = "pending"
                            await s.commit()

            return Ctx()

    monkeypatch.setattr("rumbo.jobs.inbound_mail_purge.get_sessionmaker", lambda: Racy())
    assert await purge_inbound_mail(None, NOW) == 0  # type: ignore[arg-type]
    assert await row_key(maker, rid) == key
    assert len(stored_files(storage)) == 1


async def test_stale_temp_files_are_swept(setup, maker, storage) -> None:  # type: ignore[no-untyped-def]
    await storage.put(b"x")
    shard = next(p for p in storage._root.iterdir() if p.is_dir())  # noqa: SLF001
    stale = shard / ("ab" + "5" * 30 + ".tmp")
    stale.write_bytes(b"x")
    old = (NOW - 2 * DAY).timestamp()
    os.utime(stale, (old, old))
    async with maker() as db:
        await purge_inbound_mail(db, NOW)
    assert not stale.exists()


def _temp_file(root: Path, age: timedelta, digit: str) -> Path:
    shard = root / "ab"
    shard.mkdir(parents=True, exist_ok=True)
    path = shard / ("ab" + digit * 30 + ".tmp")
    path.write_bytes(b"x")
    stamp = (NOW - age).timestamp()
    os.utime(path, (stamp, stamp))
    return path


async def test_storage_dir_temp_files_are_swept(setup, maker) -> None:  # type: ignore[no-untyped-def]
    root = Settings().storage_dir  # type: ignore[call-arg]
    assert root.name == "docs"
    stale = _temp_file(root, 2 * DAY, "6")
    fresh = _temp_file(root, timedelta(minutes=5), "7")
    await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    assert not stale.exists()
    assert fresh.exists()


async def test_sweep_failure_is_logged_without_details_and_job_completes(  # type: ignore[no-untyped-def]
    setup, maker, storage, monkeypatch, caplog
) -> None:
    await add_mail(maker, storage, age=31 * DAY)

    async def boom(self: FileStorage, older_than: float) -> int:
        raise RuntimeError("/secret/path/booking-mail.eml")

    monkeypatch.setattr(FileStorage, "sweep_temp_files", boom)
    with caplog.at_level(logging.WARNING, logger="rumbo.jobs.inbound_mail_purge"):
        assert await purge_inbound_mail(None, NOW) == 1  # type: ignore[arg-type]
    msgs = [r.getMessage() for r in caplog.records if "sweep" in r.getMessage()]
    assert len(msgs) == 2
    assert any("inbound" in m for m in msgs) and any("storage_dir" in m for m in msgs)
    assert all("RuntimeError" in m and "secret" not in m and ".eml" not in m for m in msgs)


async def test_orphan_delete_error_is_summarised_once_and_others_are_swept(  # type: ignore[no-untyped-def]
    setup, maker, storage, monkeypatch, caplog
) -> None:
    orphans = []
    for _ in range(3):
        key = await storage.put(b"left behind")
        age_file(storage, key, 2 * DAY)
        orphans.append(key)
    bad = orphans[0]
    real_delete = FileStorage.delete

    async def flaky(self: FileStorage, key: str) -> None:
        if key == bad:
            raise RuntimeError(f"/secret/path/{key}/booking-mail.eml")
        await real_delete(self, key)

    monkeypatch.setattr(FileStorage, "delete", flaky)
    with caplog.at_level(logging.WARNING, logger="rumbo.jobs.inbound_mail_purge"):
        await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    remaining = {p.name for p in stored_files(storage)}
    assert remaining == {bad}
    msgs = [r.getMessage() for r in caplog.records if "orphan" in r.getMessage()]
    assert len(msgs) == 1
    assert "RuntimeError" in msgs[0] and "1" in msgs[0]
    assert "secret" not in msgs[0] and ".eml" not in msgs[0] and bad not in msgs[0]


async def test_broken_storage_logs_one_orphan_warning_per_run(  # type: ignore[no-untyped-def]
    setup, maker, storage, monkeypatch, caplog
) -> None:
    for _ in range(3):
        key = await storage.put(b"left behind")
        age_file(storage, key, 2 * DAY)

    async def boom(self: FileStorage, key: str) -> None:
        raise RuntimeError("/secret/path")

    monkeypatch.setattr(FileStorage, "delete", boom)
    with caplog.at_level(logging.WARNING, logger="rumbo.jobs.inbound_mail_purge"):
        await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    msgs = [r.getMessage() for r in caplog.records if "orphan" in r.getMessage()]
    assert len(msgs) == 1 and "3" in msgs[0] and "RuntimeError" in msgs[0]


async def test_orphan_sweep_propagates_cancellation(  # type: ignore[no-untyped-def]
    setup, maker, storage, monkeypatch
) -> None:
    key = await storage.put(b"left behind")
    age_file(storage, key, 2 * DAY)

    async def cancelled(self: FileStorage, key: str) -> None:
        raise asyncio.CancelledError

    monkeypatch.setattr(FileStorage, "delete", cancelled)
    with pytest.raises(asyncio.CancelledError):
        await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]


async def test_unexpected_delete_error_in_main_loop_is_summarised_and_rest_runs(  # type: ignore[no-untyped-def]
    setup, maker, storage, monkeypatch, caplog
) -> None:
    mails = [await add_mail(maker, storage, age=(31 + i) * DAY) for i in range(3)]
    bad_id, bad_key = mails[0]
    orphan = await storage.put(b"left behind")
    age_file(storage, orphan, 2 * DAY)
    real_delete = FileStorage.delete

    async def flaky(self: FileStorage, key: str) -> None:
        if key == bad_key:
            raise RuntimeError(f"/secret/path/{key}/booking-mail.eml")
        await real_delete(self, key)

    monkeypatch.setattr(FileStorage, "delete", flaky)
    with caplog.at_level(logging.WARNING, logger="rumbo.jobs.inbound_mail_purge"):
        await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    # the other mails and the orphan sweep ran; the failed blob stays for the sweep to retry
    assert {p.name for p in stored_files(storage)} == {bad_key}
    for rid, _ in mails:
        assert await row_key(maker, rid) is None  # key cleared first: nothing references the blob
    msgs = [r.getMessage() for r in caplog.records if "purge" in r.getMessage()]
    assert len(msgs) == 1
    assert "RuntimeError" in msgs[0] and "1" in msgs[0]
    assert "secret" not in msgs[0] and ".eml" not in msgs[0] and bad_key not in msgs[0]


async def test_unexpected_delete_error_in_main_loop_does_not_skip_temp_sweep(  # type: ignore[no-untyped-def]
    setup, maker, storage, monkeypatch
) -> None:
    await add_mail(maker, storage, age=31 * DAY)
    swept: list[str] = []
    real_sweep = FileStorage.sweep_temp_files

    async def spy(self: FileStorage, *, older_than: float) -> int:
        swept.append("x")
        return await real_sweep(self, older_than=older_than)

    async def boom(self: FileStorage, key: str) -> None:
        raise RuntimeError("disk gone")

    monkeypatch.setattr(FileStorage, "delete", boom)
    monkeypatch.setattr(FileStorage, "sweep_temp_files", spy)
    await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
    assert len(swept) == 2


async def test_main_loop_delete_propagates_cancellation(  # type: ignore[no-untyped-def]
    setup, maker, storage, monkeypatch
) -> None:
    await add_mail(maker, storage, age=31 * DAY)

    async def cancelled(self: FileStorage, key: str) -> None:
        raise asyncio.CancelledError

    monkeypatch.setattr(FileStorage, "delete", cancelled)
    with pytest.raises(asyncio.CancelledError):
        await purge_inbound_mail(None, NOW)  # type: ignore[arg-type]
