"""Job definition and the runner that wraps every job run.

A job is a plain async function `(session, now) -> int` (the number of rows it handled).
The runner gives it a session, takes a per-job Postgres advisory lock so only one worker runs
a job at a time, commits on success and logs (never raises) on failure.
"""

import hashlib
import logging
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import UTC, datetime

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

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
    try:
        async with sessionmaker() as session, session.begin():
            # Transaction-level lock: released on commit/rollback, even if the worker dies.
            locked = await session.scalar(
                text("SELECT pg_try_advisory_xact_lock(:key)"), {"key": lock_key(job.name)}
            )
            if not locked:
                logger.info("job %s skipped: another worker holds the lock", job.name)
                return False
            handled = await job.func(session, clock())
        logger.info("job %s done (%d rows)", job.name, handled)
        return True
    except Exception:
        logger.exception("job %s failed", job.name)
        return False
