"""Every minute: extract booking drafts from `pending` inbound emails (rumbo-2m3.3).

Each email is processed in its own session and transaction (`extract_email` commits its own
outcome), so one bad mail never blocks the others and a worker kill loses at most the row in
flight, which is still `pending` and picked up again. Transient failures back off
(`next_attempt_at`) and fail after MAX_ATTEMPTS; nothing stays pending forever. The runner's
session only holds the advisory lock.

File rows (`kind` 'file', rumbo-3br) are picked by the same query: the upload runs one inline right
after its response and sets `next_attempt_at` ahead (the in-flight window), so the job only
recovers a lost inline run and never extracts the same file twice at once.
"""

import logging
from datetime import datetime

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.extraction import MAX_ATTEMPTS, extract_email
from rumbo.bookings.models import InboundEmail
from rumbo.common.db import get_sessionmaker
from rumbo.config import get_settings
from rumbo.integrations.geocoding.maptiler import get_geocoder
from rumbo.jobs.inbound_email_poll import get_storage
from rumbo.jobs.runner import Job

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 60
MAX_PER_RUN = 10

__all__ = ["JOB", "MAX_ATTEMPTS", "extract_pending_emails", "get_geocoder", "get_storage"]


async def extract_pending_emails(_session: AsyncSession, now: datetime) -> int:
    """Returns the number of emails that reached a final or retry state this run."""
    settings = get_settings()
    sessionmaker = get_sessionmaker()
    async with sessionmaker() as db:
        ids = (
            await db.scalars(
                select(InboundEmail.id)
                .where(
                    InboundEmail.status == "pending",
                    or_(
                        InboundEmail.next_attempt_at.is_(None), InboundEmail.next_attempt_at <= now
                    ),
                )
                .order_by(InboundEmail.received_at)
                .limit(MAX_PER_RUN)
            )
        ).all()
    if not ids:
        return 0
    storage = get_storage(settings)
    geocoder = get_geocoder(settings)
    handled = 0
    for email_id in ids:
        status = await extract_email(sessionmaker, storage, settings, geocoder, email_id, now)
        if status not in ("skipped", "error"):
            handled += 1
    return handled


JOB = Job(name="booking_extraction", func=extract_pending_emails, interval_seconds=INTERVAL_SECONDS)
