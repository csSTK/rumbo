"""Periodic job that fails planner runs left `running` by a restart (draft and reflow only)."""

from datetime import datetime, timedelta

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.config import get_settings
from rumbo.jobs.runner import Job
from rumbo.planner.runs import fail_stale_runs

INTERVAL_SECONDS = 5 * 60
# A live pipeline is bounded by RUMBO_DRAFT_TIMEOUT (draft and reflow alike). Twice that
# leaves room for its final write, so only runs whose task is gone count as stale.
STALE_AFTER_TIMEOUTS = 2
STALE_ERROR = "The run was interrupted before it finished. Try again."


def stale_cutoff(now: datetime, draft_timeout: float) -> datetime:
    return now - timedelta(seconds=STALE_AFTER_TIMEOUTS * draft_timeout)


async def fail_stale_planner_runs(session: AsyncSession, now: datetime) -> int:
    cutoff = stale_cutoff(now, get_settings().draft_timeout)
    return await fail_stale_runs(session, cutoff, STALE_ERROR)


JOB = Job(
    name="stale_planner_runs", func=fail_stale_planner_runs, interval_seconds=INTERVAL_SECONDS
)
