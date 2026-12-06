from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import MagicLinkToken, Session, User

HASH = "a" * 64


def _later() -> datetime:
    return datetime.now(UTC) + timedelta(minutes=15)


async def _user(db: AsyncSession, email: str = "a@example.com") -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


async def test_user_gets_defaults_and_unique_inbox_token(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    other = await _user(db_session, "b@example.com")
    assert user.id is not None
    assert user.home_currency == "EUR"
    assert user.locale == "en"
    assert user.theme == "system"
    assert user.display_name == ""
    assert user.inbox_token and user.inbox_token != other.inbox_token


async def test_user_email_is_unique(db_session: AsyncSession) -> None:
    await _user(db_session)
    db_session.add(User(email="a@example.com"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_magic_link_token_stores_only_hash_and_is_unique(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    link = MagicLinkToken(user_id=user.id, token_hash=HASH, expires_at=_later())
    db_session.add(link)
    await db_session.flush()
    assert link.used_at is None
    columns = {c.name for c in MagicLinkToken.__table__.columns}
    assert "token_hash" in columns
    assert "token" not in columns
    db_session.add(MagicLinkToken(user_id=user.id, token_hash=HASH, expires_at=_later()))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_session_stores_only_hash_and_is_unique(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    session = Session(user_id=user.id, session_hash=HASH, expires_at=_later())
    db_session.add(session)
    await db_session.flush()
    assert session.last_seen_at is not None
    columns = {c.name for c in Session.__table__.columns}
    assert "session_hash" in columns
    assert "session_id" not in columns
    db_session.add(Session(user_id=user.id, session_hash=HASH, expires_at=_later()))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_deleting_user_removes_tokens_and_sessions(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(MagicLinkToken(user_id=user.id, token_hash=HASH, expires_at=_later()))
    db_session.add(Session(user_id=user.id, session_hash="b" * 64, expires_at=_later()))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM users WHERE id = :id"), {"id": user.id})
    assert (await db_session.execute(select(MagicLinkToken))).first() is None
    assert (await db_session.execute(select(Session))).first() is None


async def test_magic_link_token_login_code_columns_default_to_unset(
    db_session: AsyncSession,
) -> None:
    user = await _user(db_session)
    token = MagicLinkToken(user_id=user.id, token_hash="c" * 64, expires_at=_later())
    db_session.add(token)
    await db_session.flush()
    await db_session.refresh(token)
    assert token.nonce_hash is None
    assert token.device_hint is None
    assert token.code_hash is None
    assert token.code_expires_at is None
    assert token.code_attempts == 0


async def test_consume_magic_link_accepts_a_token_without_nonce_hash(
    db_session: AsyncSession,
) -> None:
    from rumbo.auth.service import consume_magic_link
    from rumbo.common.auth import hash_token

    user = await _user(db_session)
    db_session.add(
        MagicLinkToken(
            user_id=user.id,
            token_hash=hash_token("old-token"),
            expires_at=_later(),
            nonce_hash=None,
        )
    )
    await db_session.flush()
    consumed = await consume_magic_link(db_session, "old-token")
    assert consumed is not None and consumed.id == user.id
