"""Daily job that emails users before a vault document expires.

Reminders go out 90, 30 and 7 days before `expires_on`, each threshold once (tracked in
`documents.reminders_sent`). A threshold is only marked sent after the mail went out, so a mail
failure is retried on the next run. If several thresholds were crossed since the last run, only
the nearest one is mailed and the passed ones are marked as sent. The mail carries just the
document kind and expiry date, never title, number or file name; an in-app notification with
the same content is created together with the mark, each mail's mark in its own commit.
"""

import logging
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth.models import User
from rumbo.common.db import get_sessionmaker
from rumbo.documents.models import Document
from rumbo.integrations.email import MailError, get_mailer, render_document_expiry
from rumbo.jobs.runner import Job
from rumbo.notifications.service import create_notification

logger = logging.getLogger(__name__)

REMINDER_DAYS = (90, 30, 7)
INTERVAL_SECONDS = 24 * 60 * 60


async def send_document_reminders(maker: async_sessionmaker[AsyncSession], now: datetime) -> int:
    """Send due reminders. Returns the number of mails sent.

    Every mark is committed in its own short transaction right after its mail, so a later
    failure (another document, the runner) can never roll back the mark of a mail already sent.
    """
    today = now.date()
    async with maker() as session:
        rows = (
            await session.execute(
                select(Document.id, Document.kind, Document.expires_on, User.email, User.locale)
                .join(User, User.id == Document.user_id)
                .where(Document.expires_on.is_not(None), Document.expires_on >= today)
            )
        ).all()
    mailer = get_mailer()
    sent_count = 0
    for doc_id, kind, expires_on, email, locale in rows:
        if expires_on is None:
            continue
        days_left = (expires_on - today).days
        crossed = {t for t in REMINDER_DAYS if days_left <= t}
        try:
            async with maker() as session:
                doc = await session.get(Document, doc_id)
                if doc is None or not crossed - set(doc.reminders_sent):
                    continue
                mail = render_document_expiry(kind, expires_on, days_left, locale)
                await mailer.send(to=email, subject=mail.subject, text=mail.text, html=mail.html)
                # Mail went out: persist the mark (and its notification) at once.
                doc.reminders_sent = sorted(crossed | set(doc.reminders_sent), reverse=True)
                # Kind and date only, like the mail.
                create_notification(
                    session,
                    doc.user_id,
                    "document_expiring",
                    None,
                    {"kind": kind, "date": expires_on.isoformat(), "url": "/documents"},
                )
                await session.commit()
        except MailError:
            logger.warning("document reminder mail failed; retrying next run")
            continue
        except Exception:
            # One bad document must not abort the run or undo marks already committed.
            logger.exception("document reminder failed unexpectedly; retrying next run")
            continue
        sent_count += 1
    return sent_count


async def run_document_reminders(session: AsyncSession, now: datetime) -> int:
    # `session` only holds the runner's transaction; the work uses its own short transactions.
    return await send_document_reminders(get_sessionmaker(), now)


JOB = Job(name="document_reminders", func=run_document_reminders, interval_seconds=INTERVAL_SECONDS)
