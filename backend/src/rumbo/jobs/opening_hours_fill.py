"""Hourly: fill missing opening hours of the places on current and upcoming trips from
OpenStreetMap and refresh stored ones every 30 days (see `rumbo.pois.hours_fill`). At most
`OPENING_HOURS_FILL_BATCH` places per run and `OPENING_HOURS_DAILY_CAP` Overpass calls per 24 h.
The work runs in its own short transactions; the runner session only holds the advisory lock."""

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.db import get_sessionmaker
from rumbo.config import get_settings
from rumbo.integrations.daily_cap import shared_cap
from rumbo.integrations.pois import get_poi_source
from rumbo.jobs.runner import Job
from rumbo.pois.hours_fill import fill_current_trips

INTERVAL_SECONDS = 60 * 60


@asynccontextmanager
async def _transaction() -> AsyncIterator[AsyncSession]:
    async with get_sessionmaker()() as session, session.begin():
        yield session


async def run_opening_hours_fill(session: AsyncSession, now: datetime) -> int:
    settings = get_settings()
    return await fill_current_trips(
        _transaction,
        get_poi_source(settings),
        now,
        batch=settings.opening_hours_fill_batch,
        cap=shared_cap("opening-hours-fill", settings.opening_hours_daily_cap),
    )


JOB = Job(name="opening_hours_fill", func=run_opening_hours_fill, interval_seconds=INTERVAL_SECONDS)
