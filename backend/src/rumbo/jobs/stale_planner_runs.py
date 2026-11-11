"""Periodic job for planner runs: fails draft/reflow runs still `running` after a restart, and
discards feasibility fix proposals nobody applied or discarded within `PROPOSAL_RETENTION_DAYS`."""

from datetime import datetime, timedelta

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.config import get_settings
from rumbo.jobs.runner import Job
from rumbo.planner.models import PlannerRun
from rumbo.planner.runs import fail_stale_runs

INTERVAL_SECONDS = 5 * 60
# A live pipeline is bounded by RUMBO_DRAFT_TIMEOUT (draft and reflow alike). Twice that
# leaves room for its final write, so only runs whose task is gone count as stale.
STALE_AFTER_TIMEOUTS = 2
STALE_ERROR = "The run was interrupted before it finished. Try again."
STALE_ERROR_CODE = "interrupted"
# Unapplied feasibility fix proposals are discarded after this many days (by creation time).
PROPOSAL_RETENTION_DAYS = 7


def stale_cutoff(now: datetime, draft_timeout: float) -> datetime:
    return now - timedelta(seconds=STALE_AFTER_TIMEOUTS * draft_timeout)


async def fail_stale_planner_runs(session: AsyncSession, now: datetime) -> int:
    cutoff = stale_cutoff(now, get_settings().draft_timeout)
    return await fail_stale_runs(session, cutoff, STALE_ERROR, STALE_ERROR_CODE)


async def discard_stale_feasibility_proposals(session: AsyncSession, now: datetime) -> int:
    """Feasibility fix runs are created `proposed` and never `running`; one nobody applied or
    discarded within the retention window is discarded here, like a user discard. Nothing else
    is touched (days and stops are never changed by a discard)."""
    cutoff = now - timedelta(days=PROPOSAL_RETENTION_DAYS)
    result = await session.execute(
        update(PlannerRun)
        .where(
            PlannerRun.kind == "feasibility",
            PlannerRun.status == "proposed",
            PlannerRun.created_at < cutoff,
        )
        .values(status="discarded")
        .returning(PlannerRun.id)
    )
    return len(result.all())


async def run_stale_planner_runs(session: AsyncSession, now: datetime) -> int:
    failed = await fail_stale_planner_runs(session, now)
    discarded = await discard_stale_feasibility_proposals(session, now)
    return failed + discarded


JOB = Job(name="stale_planner_runs", func=run_stale_planner_runs, interval_seconds=INTERVAL_SECONDS)
