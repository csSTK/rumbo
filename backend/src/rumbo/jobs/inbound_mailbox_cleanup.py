"""Daily: delete old \\Seen mails from the polled IMAP mailbox (rumbo-11y.74).

The poll job only flags handled mails \\Seen and leaves them in the mailbox; our own encrypted
raw copy has its own retention. After `imap_cleanup_days` (default 30, by the mailbox's arrival
date) the \\Seen mails are deleted and expunged, in batches. Unseen mails are never touched.
A mailbox failure is logged (type only, no mail content or credentials) and retried next day.
"""

import logging
from datetime import datetime, timedelta

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.config import get_settings
from rumbo.integrations.email.imap import ImapError, get_mailbox
from rumbo.jobs.runner import Job

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 24 * 60 * 60
BATCH = 200


async def cleanup_inbound_mailbox(_session: AsyncSession, now: datetime) -> int:
    """Returns the number of mails deleted. Does nothing when IMAP is unset."""
    settings = get_settings()
    mailbox = get_mailbox(settings)
    if mailbox is None:
        return 0
    before = (now - timedelta(days=settings.imap_cleanup_days)).date()
    deleted = 0
    try:
        async with mailbox:
            uids = await mailbox.list_seen_before(before)
            for start in range(0, len(uids), BATCH):
                chunk = uids[start : start + BATCH]
                await mailbox.delete(chunk)
                deleted += len(chunk)
    except ImapError:
        logger.warning("inbound mailbox cleanup failed; retrying next run")
    return deleted


JOB = Job(
    name="inbound_mailbox_cleanup", func=cleanup_inbound_mailbox, interval_seconds=INTERVAL_SECONDS
)
