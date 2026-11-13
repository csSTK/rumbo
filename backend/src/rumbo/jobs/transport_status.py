"""Every 5 minutes: poll live status of train bookings that are due (see
`rumbo.bookings.transport_status` for the cadence, provider routing and notification rules)."""

from datetime import datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.transport_status import poll_transport_status
from rumbo.common.db import get_sessionmaker
from rumbo.integrations.transport import get_transport_sources
from rumbo.jobs.runner import Job

INTERVAL_SECONDS = 5 * 60


async def run_transport_status(_session: AsyncSession, now: datetime) -> int:
    """The runner's session only holds the advisory lock; data work uses its own short
    transactions (see the service docstring)."""
    return await poll_transport_status(get_sessionmaker(), now, get_transport_sources())


JOB = Job(name="transport_status", func=run_transport_status, interval_seconds=INTERVAL_SECONDS)
