"""Every minute: fetch unseen booking emails from the IMAP mailbox and store them as `pending`.

Each stored mail gets its own transaction (`ingest_raw_email` opens a session from the
sessionmaker and commits), and only after that commit is the mail flagged \\Seen. So a later
failure, a worker kill or a failed commit can never leave a mail \\Seen without its row; the
worst case is a re-delivery, which the per-user Message-ID unique constraint turns into a
no-op duplicate. The advisory lock taken by `run_job` lives in the runner's own transaction and
is unaffected by those commits.

Dropped mails (unknown token, oversized, duplicate, unparseable headers) are flagged \\Seen at
once: retrying cannot change the outcome. Mails are kept in the mailbox (not deleted or moved);
the raw copy lives in our own storage. A mail whose fetch or ingest fails is left unseen,
logged without its content, and retried later, while the other mails carry on.

Failed mails queue behind those not tried yet (least recently failed first), so mails that always
fail cannot fill every run. None is ever given up or flagged \\Seen: we cannot tell for sure that
a failure is permanent. The queue is in memory; after a restart the failing mails are tried once
more and then queue again.
"""

import logging
from datetime import datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.inbound import IngestOutcome, inbound_storage, ingest_raw_email
from rumbo.common.db import get_sessionmaker
from rumbo.common.storage import FileStorage
from rumbo.config import Settings, get_settings
from rumbo.integrations.email.imap import ImapError, MessageRef, get_mailbox
from rumbo.jobs.runner import Job

logger = logging.getLogger(__name__)

INTERVAL_SECONDS = 60
MAX_PER_RUN = 50

# UIDs of mails that failed, least recently failed first (a dict as an ordered set).
_failed: dict[str, None] = {}


def _queue(unseen: list[MessageRef]) -> list[MessageRef]:
    """This run's mails: untried ones first, then earlier failures, at most MAX_PER_RUN."""
    by_uid = {ref.uid: ref for ref in unseen}
    for uid in [u for u in _failed if u not in by_uid]:
        del _failed[uid]  # gone from the mailbox or handled
    fresh = [ref for ref in unseen if ref.uid not in _failed]
    return (fresh + [by_uid[uid] for uid in _failed])[:MAX_PER_RUN]


def _mark_failed(uid: str) -> None:
    _failed.pop(uid, None)  # to the back of the queue
    _failed[uid] = None


def get_storage(settings: Settings) -> FileStorage:
    return inbound_storage(settings)


async def poll_inbound_email(_session: AsyncSession, now: datetime) -> int:
    """Returns the number of mails stored. Does nothing when IMAP or IMAP_ADDRESS is unset.

    The runner's session is not used for data: it only holds the advisory lock.
    """
    settings = get_settings()
    mailbox = get_mailbox(settings)
    if mailbox is None or not settings.imap_address:
        return 0
    storage = get_storage(settings)
    sessionmaker = get_sessionmaker()
    stored = 0
    try:
        async with mailbox:
            for ref in _queue(await mailbox.list_unseen()):
                if ref.size > settings.imap_max_bytes:
                    logger.warning("inbound mail dropped: too large (%d bytes)", ref.size)
                    await mailbox.mark_seen(ref.uid)
                    continue
                try:
                    raw = await mailbox.fetch_raw(ref.uid)
                except ImapError:
                    logger.warning("inbound mail fetch failed; retrying later")
                    _mark_failed(ref.uid)
                    continue
                if len(raw) > settings.imap_max_bytes:
                    logger.warning("inbound mail dropped: too large (%d bytes)", len(raw))
                else:
                    try:
                        outcome = await ingest_raw_email(
                            sessionmaker, storage, raw, imap_address=settings.imap_address, now=now
                        )
                    except Exception as exc:
                        # Nothing was committed and the blob is gone; stays unseen for a retry.
                        logger.warning(
                            "inbound mail ingest failed (%s); retrying later", type(exc).__name__
                        )
                        _mark_failed(ref.uid)
                        continue
                    if outcome is IngestOutcome.STORED:
                        stored += 1
                    else:
                        logger.info("inbound mail dropped: %s", outcome.value)
                await mailbox.mark_seen(ref.uid)
    except ImapError as exc:
        logger.warning("inbound mail poll failed: %s", exc)
    return stored


JOB = Job(name="inbound_email_poll", func=poll_inbound_email, interval_seconds=INTERVAL_SECONDS)
