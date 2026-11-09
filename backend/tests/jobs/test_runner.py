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
