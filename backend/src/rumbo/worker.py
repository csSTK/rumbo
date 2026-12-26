"""Background worker process: `uv run python -m rumbo.worker`.

Runs the periodic jobs from `rumbo.jobs.registry` on an APScheduler asyncio scheduler. Several
workers may run side by side; a per-job Postgres advisory lock keeps a job single-flight.
"""

import asyncio
import logging
import signal
from datetime import UTC, datetime, timedelta
from typing import Protocol

from apscheduler.schedulers.asyncio import AsyncIOScheduler  # type: ignore[import-untyped]
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.common.db import dispose_engine, get_sessionmaker
from rumbo.config import check_startup, get_settings, log_missing_secret_key
from rumbo.jobs.registry import JOBS
from rumbo.jobs.runner import Clock, Job, run_job, utc_now

logger = logging.getLogger(__name__)

LONG_INTERVAL_SECONDS = 3600
FIRST_RUN_DELAY_SECONDS = 20
STAGGER_SECONDS = 15
MAX_MISFIRE_GRACE_SECONDS = 3600


class SchedulerLike(Protocol):
    def add_job(self, func: object, trigger: str, **kwargs: object) -> object: ...


def register_jobs(
    scheduler: SchedulerLike,
    sessionmaker: async_sessionmaker[AsyncSession],
    jobs: list[Job] | None = None,
    clock: Clock = utc_now,
) -> None:
    """Schedule every job at its interval. Each run goes through `run_job` (lock, log, no raise).

    Jobs with an interval of an hour or more first run shortly after start, staggered, so a worker
    restarted more often than their interval still runs them (they work from stored dates, so a
    run at each start is harmless). Shorter jobs keep their first run one interval after start.
    Every job has an explicit misfire grace time so a busy loop does not skip a due run.
    """
    started = datetime.now(UTC)
    slot = 0
    for job in JOBS if jobs is None else jobs:
        extra: dict[str, object] = {}
        if job.interval_seconds >= LONG_INTERVAL_SECONDS:
            delay = FIRST_RUN_DELAY_SECONDS + slot * STAGGER_SECONDS
            extra["next_run_time"] = started + timedelta(seconds=delay)
            slot += 1
        scheduler.add_job(
            run_job,
            "interval",
            args=[job, sessionmaker, clock],
            seconds=job.interval_seconds,
            id=job.name,
            max_instances=1,
            coalesce=True,
            misfire_grace_time=min(job.interval_seconds, MAX_MISFIRE_GRACE_SECONDS),
            replace_existing=True,
            **extra,
        )


async def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    settings = get_settings()
    check_startup(settings)
    log_missing_secret_key(settings)
    scheduler = AsyncIOScheduler()
    register_jobs(scheduler, get_sessionmaker())
    scheduler.start()
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    logger.info("worker started with %d job(s)", len(JOBS))
    try:
        await stop.wait()
    finally:
        try:
            scheduler.shutdown()
        finally:
            await dispose_engine()


if __name__ == "__main__":
    asyncio.run(main())
