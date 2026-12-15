"""Every 60 seconds: push trips to members' external calendars (see
`rumbo.calendar_sync.push`), so a change shows up in the calendar within two minutes."""

from datetime import datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.calendar_sync.accounts import CalendarProviders
from rumbo.calendar_sync.push import push_calendars
from rumbo.common.db import get_sessionmaker
from rumbo.config import get_settings
from rumbo.jobs.runner import Job

INTERVAL_SECONDS = 60


def get_providers() -> CalendarProviders:
    return CalendarProviders(get_settings())


async def run_calendar_push(_session: AsyncSession, now: datetime) -> int:
    """The runner's session only holds the advisory lock; every link gets its own transaction."""
    return await push_calendars(
        get_sessionmaker(),
        now,
        get_providers(),
        get_settings().calendar_sync_account_rate_limit,
    )


JOB = Job(name="calendar_push", func=run_calendar_push, interval_seconds=INTERVAL_SECONDS)
