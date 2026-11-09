"""Daily job that purges AI chat sessions inactive for longer than the retention window."""

from datetime import datetime, timedelta

from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant.models import ChatSession
from rumbo.jobs.runner import Job

CHAT_RETENTION_DAYS = 90
INTERVAL_SECONDS = 24 * 60 * 60


async def purge_chat_sessions(session: AsyncSession, now: datetime) -> int:
    """Delete chat sessions whose last message is older than the retention window.

    Messages go with them through the `chat_messages` foreign key cascade. Returns the number
    of sessions deleted.
    """
    cutoff = now - timedelta(days=CHAT_RETENTION_DAYS)
    result = await session.execute(delete(ChatSession).where(ChatSession.last_message_at < cutoff))
    return int(result.rowcount)  # type: ignore[attr-defined]


JOB = Job(name="chat_cleanup", func=purge_chat_sessions, interval_seconds=INTERVAL_SECONDS)
