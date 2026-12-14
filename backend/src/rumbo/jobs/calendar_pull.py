"""Every 10 minutes: pull time changes and deletions from members' external calendars (see
`rumbo.calendar_sync.pull`)."""

from datetime import datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.calendar_sync.accounts import CalendarProviders
from rumbo.calendar_sync.pull import pull_calendars
from rumbo.common.db import get_sessionmaker
from rumbo.config import get_settings
from rumbo.jobs.runner import Job

INTERVAL_SECONDS = 600


def get_providers() -> CalendarProviders:
    return CalendarProviders(get_settings())


async def run_calendar_pull(_session: AsyncSession, now: datetime) -> int:
    """The runner's session only holds the advisory lock; every link gets its own transaction."""
    return await pull_calendars(
        get_sessionmaker(),
        now,
        get_providers(),
        get_settings().calendar_sync_account_rate_limit,
    )


JOB = Job(name="calendar_pull", func=run_calendar_pull, interval_seconds=INTERVAL_SECONDS)
