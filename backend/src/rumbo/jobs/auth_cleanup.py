from datetime import datetime

from sqlalchemy import delete, or_
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import MagicLinkToken, Session
from rumbo.jobs.runner import Job

INTERVAL_SECONDS = 6 * 60 * 60


async def purge_auth(session: AsyncSession, now: datetime) -> int:
    """Delete expired or used magic-link tokens and expired sessions; returns rows deleted."""
    tokens = await session.execute(
        delete(MagicLinkToken).where(
            or_(MagicLinkToken.expires_at <= now, MagicLinkToken.used_at.is_not(None))
        )
    )
    sessions = await session.execute(delete(Session).where(Session.expires_at <= now))
    return int(tokens.rowcount) + int(sessions.rowcount)  # type: ignore[attr-defined]


JOB = Job(name="auth_cleanup", func=purge_auth, interval_seconds=INTERVAL_SECONDS)
