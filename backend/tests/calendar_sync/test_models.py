import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.calendar_sync.models import CalendarAccount, CalendarOAuthState
from rumbo.common.crypto import SecretCipher


async def _user(db: AsyncSession) -> User:
    user = User(email=f"{uuid.uuid4().hex[:8]}@example.com")
    db.add(user)
    await db.flush()
    return user


def _account(user: User, **overrides: object) -> CalendarAccount:
    values: dict[str, object] = {
        "user_id": user.id,
        "provider": "google",
        "credentials_encrypted": SecretCipher("k" * 32).encrypt("refresh-token"),
        "hint": "me@example.com",
    }
    values.update(overrides)
    return CalendarAccount(**values)


def _state(user: User, **overrides: object) -> CalendarOAuthState:
    now = datetime.now(UTC)
    values: dict[str, object] = {
        "state_hash": uuid.uuid4().hex + uuid.uuid4().hex,
        "user_id": user.id,
        "session_hash": uuid.uuid4().hex + uuid.uuid4().hex,
        "code_verifier_encrypted": SecretCipher("k" * 32).encrypt("verifier"),
        "expires_at": now + timedelta(minutes=10),
    }
    values.update(overrides)
    return CalendarOAuthState(**values)


async def test_account_defaults(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    account = _account(user)
    db_session.add(account)
    await db_session.flush()
    await db_session.refresh(account)
    assert account.id is not None
    assert account.status == "active"
    assert account.failure_count == 0
    assert account.next_allowed_at is None
    assert account.caldav_url is None
    assert account.caldav_username is None
    assert account.created_at is not None
    assert account.updated_at is not None


async def test_rejects_second_account_for_same_user(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_account(user))
    await db_session.flush()
    db_session.add(_account(user, provider="caldav"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_rejects_unknown_provider(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_account(user, provider="outlook"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_rejects_unknown_status(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_account(user, status="paused"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


@pytest.mark.parametrize("status", ["active", "reconnect_needed", "disconnecting"])
async def test_accepts_known_statuses(db_session: AsyncSession, status: str) -> None:
    user = await _user(db_session)
    db_session.add(_account(user, status=status))
    await db_session.flush()


async def test_credentials_are_stored_as_cipher_tokens(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_account(user))
    db_session.add(_state(await _user(db_session)))
    await db_session.flush()
    creds = (
        await db_session.execute(text("SELECT credentials_encrypted FROM calendar_accounts"))
    ).scalar_one()
    verifier = (
        await db_session.execute(text("SELECT code_verifier_encrypted FROM calendar_oauth_states"))
    ).scalar_one()
    assert creds.startswith("v1:") and creds != "refresh-token"
    assert verifier.startswith("v1:") and verifier != "verifier"


async def test_state_defaults(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    state = _state(user)
    db_session.add(state)
    await db_session.flush()
    await db_session.refresh(state)
    assert state.used_at is None
    assert state.created_at is not None


async def test_deleting_user_cascades_accounts_and_states(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    db_session.add(_account(user))
    db_session.add(_state(user))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM users WHERE id = :id"), {"id": user.id})
    db_session.expire_all()
    assert (await db_session.execute(select(CalendarAccount))).first() is None
    assert (await db_session.execute(select(CalendarOAuthState))).first() is None
