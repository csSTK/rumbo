import logging
from datetime import UTC, datetime

import pytest
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.jobs.runner import Job, lock_key, run_job

FAKE_NOW = datetime(2030, 5, 5, tzinfo=UTC)


@pytest.fixture
async def sessionmaker(database_url: str):
    engine = create_async_engine(database_url, poolclass=NullPool)
    yield async_sessionmaker(engine, expire_on_commit=False)
    await engine.dispose()


async def test_job_gets_session_and_fake_clock(sessionmaker) -> None:
    seen: list[datetime] = []

    async def func(session: AsyncSession, now: datetime) -> int:
        await session.execute(text("SELECT 1"))
        seen.append(now)
        return 1

    assert await run_job(Job("ok", func, 60), sessionmaker, lambda: FAKE_NOW) is True
    assert seen == [FAKE_NOW]


async def test_failure_is_logged_not_raised(sessionmaker, caplog) -> None:
    async def func(session: AsyncSession, now: datetime) -> int:
        raise RuntimeError("boom")

    with caplog.at_level(logging.ERROR):
        assert await run_job(Job("bad", func, 60), sessionmaker, lambda: FAKE_NOW) is False
    assert "job bad failed" in caplog.text


async def test_skipped_while_another_worker_holds_the_lock(sessionmaker) -> None:
    calls: list[datetime] = []

    async def func(session: AsyncSession, now: datetime) -> int:
        calls.append(now)
        return 0

    job = Job("locked", func, 60)
    async with sessionmaker() as other, other.begin():
        await other.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": lock_key(job.name)})
        assert await run_job(job, sessionmaker, lambda: FAKE_NOW) is False
        assert calls == []

    assert await run_job(job, sessionmaker, lambda: FAKE_NOW) is True
    assert len(calls) == 1


async def test_running_job_holds_no_open_transaction_pinning_the_sync_cursor(sessionmaker) -> None:
    # sync pull computes its cursor as min(xact_start) of other open transactions; a job that
    # does network I/O must not keep a lock-only transaction open for its whole run. Only the
    # connection holding the job's own advisory lock is inspected: other backends on the shared
    # test database (pooled leftovers, fixture transactions) are none of this test's business.
    name = "cursor"
    key = lock_key(name)
    seen: list[tuple[int, object, str]] = []

    async def func(session: AsyncSession, now: datetime) -> int:
        async with sessionmaker() as probe:
            rows = (
                await probe.execute(
                    text(
                        "SELECT a.pid, a.xact_start, a.state FROM pg_locks l"
                        " JOIN pg_stat_activity a ON a.pid = l.pid"
                        " WHERE l.locktype = 'advisory' AND l.granted"
                        " AND l.database = (SELECT oid FROM pg_database"
                        "                   WHERE datname = current_database())"
                        " AND l.classid::bigint = :classid AND l.objid::bigint = :objid"
                        " AND l.pid <> pg_backend_pid()"
                    ),
                    {"classid": (key >> 32) & 0xFFFFFFFF, "objid": key & 0xFFFFFFFF},
                )
            ).all()
        seen.extend((r.pid, r.xact_start, r.state) for r in rows)
        return 0

    assert await run_job(Job(name, func, 60), sessionmaker, lambda: FAKE_NOW) is True
    assert len(seen) == 1, "exactly one backend holds the job's advisory lock"
    _pid, xact_start, state = seen[0]
    assert xact_start is None
    assert state != "idle in transaction"


async def test_lock_is_released_after_failure(sessionmaker) -> None:
    async def boom(session: AsyncSession, now: datetime) -> int:
        raise RuntimeError("boom")

    async def ok(session: AsyncSession, now: datetime) -> int:
        return 0

    assert await run_job(Job("again", boom, 60), sessionmaker, lambda: FAKE_NOW) is False
    assert await run_job(Job("again", ok, 60), sessionmaker, lambda: FAKE_NOW) is True


async def test_overlapping_runs_are_prevented_while_job_is_running(sessionmaker) -> None:
    inner: list[bool] = []
    job: Job

    async def func(session: AsyncSession, now: datetime) -> int:
        inner.append(await run_job(job, sessionmaker, lambda: FAKE_NOW))
        return 0

    job = Job("overlap", func, 60)
    assert await run_job(job, sessionmaker, lambda: FAKE_NOW) is True
    assert inner == [False]
