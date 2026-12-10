"""Every 5 minutes: create check-in, time-to-leave and lodging check-out reminders (see
`rumbo.notifications.reminders`). The push goes out through the existing `push_delivery` job."""

from datetime import datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.db import get_sessionmaker
from rumbo.jobs.runner import Job
from rumbo.notifications.reminders import create_due_reminders

INTERVAL_SECONDS = 5 * 60


async def run_on_trip_reminders(_session: AsyncSession, now: datetime) -> int:
    """The runner's session only holds the advisory lock; the work uses its own short
    transactions."""
    return await create_due_reminders(get_sessionmaker(), now)


JOB = Job(name="on_trip_reminders", func=run_on_trip_reminders, interval_seconds=INTERVAL_SECONDS)
