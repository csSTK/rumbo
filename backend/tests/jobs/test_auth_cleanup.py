# ruff: noqa: S106
from datetime import UTC, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import MagicLinkToken, Session, User
from rumbo.jobs.auth_cleanup import purge_auth

NOW = datetime(2026, 1, 1, 12, tzinfo=UTC)
HOUR = timedelta(hours=1)


async def _user(db: AsyncSession) -> User:
    user = User(email=f"u{datetime.now().timestamp()}@example.com")
    db.add(user)
    await db.flush()
    return user


async def test_purge_removes_only_expired_or_used(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add_all(
        [
            MagicLinkToken(user_id=user.id, token_hash="expired", expires_at=NOW - HOUR),
            MagicLinkToken(
                user_id=user.id, token_hash="used", expires_at=NOW + HOUR, used_at=NOW - HOUR
            ),
            MagicLinkToken(user_id=user.id, token_hash="fresh", expires_at=NOW + HOUR),
            Session(user_id=user.id, session_hash="old", expires_at=NOW - HOUR),
            Session(user_id=user.id, session_hash="live", expires_at=NOW + HOUR),
        ]
    )
    await db_session.flush()

    assert await purge_auth(db_session, NOW) == 3

    tokens = (await db_session.scalars(select(MagicLinkToken.token_hash))).all()
    sessions = (await db_session.scalars(select(Session.session_hash))).all()
    assert tokens == ["fresh"]
    assert sessions == ["live"]


async def test_purge_follows_the_clock(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(Session(user_id=user.id, session_hash="s", expires_at=NOW + HOUR))
    await db_session.flush()

    assert await purge_auth(db_session, NOW) == 0
    assert await purge_auth(db_session, NOW + 2 * HOUR) == 1
