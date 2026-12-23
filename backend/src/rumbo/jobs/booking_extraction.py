"""Every minute: extract booking drafts from `pending` inbound emails (rumbo-2m3.3).

Each email is processed in its own session and transaction (`extract_email` commits its own
outcome), so one bad mail never blocks the others and a worker kill loses at most the row in
flight, which is still `pending` and picked up again. Transient failures back off
(`next_attempt_at`) and fail after MAX_ATTEMPTS; nothing stays pending forever. The runner's
session only holds the advisory lock.

Fairness: every user's first due row comes before anyone's second (one user fills the batch only
when nobody else waits). Within a turn, the user whose row was started longest ago (or never) goes
first, then the oldest stored row (`created_at`; `received_at` comes from the sender's Date header),
so neither slow users nor many backlogs keep a new mail waiting. Who was served when is kept in
this process only (`_last_started`): one worker runs the job, and after a restart the order simply
starts anew. Each row's run has its own timeout (`extract_email`), and after RUN_BUDGET no further
row is started: the rest stays due for the next run.

File rows (`kind` 'file', rumbo-3br) are picked by the same query: the upload runs one inline right
after its response and sets `next_attempt_at` ahead (the in-flight window), so the job only
recovers a lost inline run and never extracts the same file twice at once.
"""

import logging
import uuid
from datetime import datetime, timedelta
from itertools import count
from time import monotonic

from sqlalchemy import func, or_, select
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
RUN_BUDGET = timedelta(minutes=5)

_starts = count(1)
_last_started: dict[uuid.UUID, int] = {}  # user -> number of their latest started row

__all__ = ["JOB", "MAX_ATTEMPTS", "extract_pending_emails", "get_geocoder", "get_storage"]


async def extract_pending_emails(_session: AsyncSession, now: datetime) -> int:
    """Returns the number of emails that reached a final or retry state this run."""
    settings = get_settings()
    sessionmaker = get_sessionmaker()
    async with sessionmaker() as db:
        turn = func.row_number().over(
            partition_by=InboundEmail.user_id,
            order_by=(InboundEmail.created_at, InboundEmail.id),
        )
        due = (
            select(
                InboundEmail.id,
                InboundEmail.user_id,
                InboundEmail.created_at,
                turn.label("turn"),
            )
            .where(
                InboundEmail.status == "pending",
                or_(InboundEmail.next_attempt_at.is_(None), InboundEmail.next_attempt_at <= now),
            )
            .subquery()
        )
        # No user can get more than a whole batch, so no more rows of one user are loaded.
        rows = (await db.execute(select(due).where(due.c.turn <= MAX_PER_RUN))).all()
        pending_users = set(
            await db.scalars(
                select(InboundEmail.user_id).where(InboundEmail.status == "pending").distinct()
            )
        )
    for user_id in _last_started.keys() - pending_users:
        del _last_started[user_id]
    batch = sorted(
        rows,
        key=lambda r: (r.turn, _last_started.get(r.user_id, 0), r.created_at, r.id),
    )[:MAX_PER_RUN]
    if not batch:
        return 0
    storage = get_storage(settings)
    geocoder = get_geocoder(settings)
    handled = 0
    started = monotonic()
    for row in batch:
        elapsed = timedelta(seconds=monotonic() - started)
        if elapsed >= RUN_BUDGET:
            break
        _last_started[row.user_id] = next(_starts)
        status = await extract_email(
            sessionmaker, storage, settings, geocoder, row.id, now + elapsed
        )
        if status not in ("skipped", "error"):
            handled += 1
    return handled


JOB = Job(name="booking_extraction", func=extract_pending_emails, interval_seconds=INTERVAL_SECONDS)
