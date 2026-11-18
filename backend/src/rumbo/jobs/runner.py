"""Job definition and the runner that wraps every job run.

A job is a plain async function `(session, now) -> int` (the number of rows it handled).
The runner gives it a session, takes a per-job session-level Postgres advisory lock on its own
connection (no open transaction) so only one worker runs a job at a time, commits on success and
logs (never raises) on failure.
"""

import hashlib
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession, async_sessionmaker

logger = logging.getLogger(__name__)

Clock = Callable[[], datetime]
JobFunc = Callable[[AsyncSession, datetime], Awaitable[int]]


def utc_now() -> datetime:
    return datetime.now(UTC)


@dataclass(frozen=True)
class Job:
    name: str
    func: JobFunc
    interval_seconds: int


def lock_key(name: str) -> int:
    """Stable signed 64-bit advisory lock key for a job name."""
    return int.from_bytes(hashlib.sha256(f"rumbo-job:{name}".encode()).digest()[:8], signed=True)


async def run_job(
    job: Job, sessionmaker: async_sessionmaker[AsyncSession], clock: Clock = utc_now
) -> bool:
    """Run `job` once. Returns True when it ran and committed, False when skipped or failed."""
    lock_conn: AsyncConnection | None = None
    key = lock_key(job.name)
    try:
        # Session-level lock on a dedicated autocommit connection: it holds no transaction, so
        # a long job never pins the sync pull cursor (min xact_start of open transactions).
        # Postgres releases it if the worker dies and the connection drops.
        engine = sessionmaker.kw["bind"]
        lock_conn = await engine.connect()
        await lock_conn.execution_options(isolation_level="AUTOCOMMIT")
        locked = await lock_conn.scalar(text("SELECT pg_try_advisory_lock(:key)"), {"key": key})
        if not locked:
            logger.info("job %s skipped: another worker holds the lock", job.name)
            await lock_conn.close()
            lock_conn = None
            return False
        async with sessionmaker() as session, session.begin():
            handled = await job.func(session, clock())
        logger.info("job %s done (%d rows)", job.name, handled)
        return True
    except Exception:
        logger.exception("job %s failed", job.name)
        return False
    finally:
        if lock_conn is not None:
            await _release(lock_conn, key)


async def _release(conn: AsyncConnection, key: int) -> None:
    released = False
    try:
        released = bool(await conn.scalar(text("SELECT pg_advisory_unlock(:key)"), {"key": key}))
    except Exception:
        logger.exception("releasing job lock failed")
    try:
        if not released:
            # Never return a connection that may still hold the lock to the pool.
            await conn.invalidate()
        await conn.close()
    except Exception:
        logger.exception("closing job lock connection failed")
