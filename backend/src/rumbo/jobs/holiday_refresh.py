"""Every 6 hours: fetch missing public holidays and refresh those older than 30 days for the
countries of current trips (see `rumbo.holidays.service.refresh_holidays`)."""

from datetime import datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.config import get_settings
from rumbo.holidays.service import refresh_holidays
from rumbo.integrations.holidays import get_holiday_source
from rumbo.jobs.runner import Job

INTERVAL_SECONDS = 6 * 60 * 60


async def run_holiday_refresh(session: AsyncSession, now: datetime) -> int:
    return await refresh_holidays(session, get_holiday_source(get_settings()), now)


JOB = Job(name="holiday_refresh", func=run_holiday_refresh, interval_seconds=INTERVAL_SECONDS)
