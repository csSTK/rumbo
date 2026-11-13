"""Daily job that emails users before a vault document expires.

Reminders go out 90, 30 and 7 days before `expires_on`, each threshold once (tracked in
`documents.reminders_sent`). A threshold is only marked sent after the mail went out, so a mail
failure is retried on the next run. If several thresholds were crossed since the last run, only
the nearest one is mailed and the passed ones are marked as sent. The mail carries just the
document kind and expiry date, never title, number or file name; an in-app notification with
the same content is created together with the mark.
"""

import logging
from datetime import datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.documents.models import Document
from rumbo.integrations.email import MailError, get_mailer, render_document_expiry
from rumbo.jobs.runner import Job
from rumbo.notifications.service import create_notification

logger = logging.getLogger(__name__)

REMINDER_DAYS = (90, 30, 7)
INTERVAL_SECONDS = 24 * 60 * 60


async def send_document_reminders(session: AsyncSession, now: datetime) -> int:
    """Send due reminders. Returns the number of mails sent."""
    today = now.date()
    rows = (
        await session.execute(
            select(Document, User)
            .join(User, User.id == Document.user_id)
            .where(Document.expires_on.is_not(None), Document.expires_on >= today)
        )
    ).all()
    mailer = get_mailer()
    sent_count = 0
    for doc, user in rows:
        expires_on = doc.expires_on
        if expires_on is None:
            continue
        days_left = (expires_on - today).days
        crossed = {t for t in REMINDER_DAYS if days_left <= t}
        if not crossed - set(doc.reminders_sent):
            continue
        try:
            mail = render_document_expiry(doc.kind, expires_on, days_left, user.locale)
            await mailer.send(to=user.email, subject=mail.subject, text=mail.text, html=mail.html)
        except MailError:
            logger.warning("document reminder mail failed; retrying next run")
            continue
        except Exception:
            # One bad document must not abort the run: run_job would roll back the marks of
            # mails already sent and they would go out again next run.
            logger.exception("document reminder failed unexpectedly; retrying next run")
            continue
        doc.reminders_sent = sorted(crossed | set(doc.reminders_sent), reverse=True)
        # Only once the mail went out and the threshold is marked: a retried mail run must not
        # leave a second notification. Kind and date only, like the mail.
        create_notification(
            session,
            user.id,
            "document_expiring",
            None,
            {"kind": doc.kind, "date": expires_on.isoformat(), "url": "/documents"},
        )
        sent_count += 1
    await session.flush()
    return sent_count


JOB = Job(
    name="document_reminders", func=send_document_reminders, interval_seconds=INTERVAL_SECONDS
)
