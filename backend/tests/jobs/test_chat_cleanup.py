# ruff: noqa: S106
from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant.models import ChatMessage, ChatSession
from rumbo.auth.models import User
from rumbo.jobs.chat_cleanup import CHAT_RETENTION_DAYS, JOB, purge_chat_sessions
from rumbo.jobs.registry import JOBS
from rumbo.trips.models import Trip

NOW = datetime(2026, 11, 9, 12, tzinfo=UTC)
DAY = timedelta(days=1)


async def _user_and_trip(db: AsyncSession) -> tuple[User, Trip]:
    user = User(email=f"chat-{datetime.now().timestamp()}@example.com")
    trip = Trip(title="Alps", travel_style="road_trip")
    db.add_all([user, trip])
    await db.flush()
    return user, trip


async def _session_with_messages(
    db: AsyncSession, user: User, trip: Trip, title: str, last_message_at: datetime
) -> ChatSession:
    chat = ChatSession(
        user_id=user.id, trip_id=trip.id, title=title, last_message_at=last_message_at
    )
    db.add(chat)
    await db.flush()
    db.add_all(
        [
            ChatMessage(
                session_id=chat.id,
                position=position,
                role=role,
                content=[{"type": "text", "text": f"{title} {position}"}],
            )
            for position, role in enumerate(["user", "assistant"])
        ]
    )
    await db.flush()
    return chat


def test_retention_is_ninety_days() -> None:
    assert CHAT_RETENTION_DAYS == 90


def test_job_is_named_and_runs_daily() -> None:
    assert JOB.name == "chat_cleanup"
    assert JOB.interval_seconds == 24 * 60 * 60


def test_job_is_registered() -> None:
    assert "chat_cleanup" in {job.name for job in JOBS}


async def test_deletes_sessions_inactive_for_more_than_ninety_days(
    db_session: AsyncSession,
) -> None:
    user, trip = await _user_and_trip(db_session)
    await _session_with_messages(db_session, user, trip, "recent", NOW - 89 * DAY)
    stale = await _session_with_messages(db_session, user, trip, "stale", NOW - 91 * DAY)
    stale_id = stale.id

    assert await purge_chat_sessions(db_session, NOW) == 1

    titles = (await db_session.scalars(select(ChatSession.title))).all()
    assert titles == ["recent"]
    stale_messages = (
        await db_session.scalars(select(ChatMessage).where(ChatMessage.session_id == stale_id))
    ).all()
    assert stale_messages == []
    remaining_messages = (await db_session.scalars(select(ChatMessage))).all()
    assert len(remaining_messages) == 2


async def test_keeps_session_exactly_at_the_retention_boundary(
    db_session: AsyncSession,
) -> None:
    user, trip = await _user_and_trip(db_session)
    await _session_with_messages(db_session, user, trip, "edge", NOW - 90 * DAY)

    assert await purge_chat_sessions(db_session, NOW) == 0


async def test_purge_follows_the_clock(db_session: AsyncSession) -> None:
    user, trip = await _user_and_trip(db_session)
    await _session_with_messages(db_session, user, trip, "chat", NOW - 10 * DAY)

    assert await purge_chat_sessions(db_session, NOW) == 0
    assert await purge_chat_sessions(db_session, NOW + 81 * DAY) == 1
