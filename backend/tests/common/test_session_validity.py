"""`session_validity_conditions`: the one rule for a still-valid session (rumbo-28d.22)."""

import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import Session, User
from rumbo.common.auth import session_validity_conditions
from rumbo.config import Settings

NOW = datetime(2026, 12, 20, 12, 0, tzinfo=UTC)


@pytest.fixture
def settings() -> Settings:
    return Settings(
        database_url="postgresql+asyncpg://x:x@localhost/x",
        secret_key="test-secret",  # type: ignore[arg-type]  # noqa: S106
        public_app_url="https://app.test",
    )


async def _valid(
    db: AsyncSession, settings: Settings, *, expires_at: datetime, created_at: datetime
) -> bool:
    user = User(email=f"{uuid.uuid4().hex}@example.com")
    db.add(user)
    await db.flush()
    row = Session(
        user_id=user.id,
        session_hash=uuid.uuid4().hex,
        expires_at=expires_at,
        created_at=created_at,
    )
    db.add(row)
    await db.flush()
    found = await db.scalar(
        select(Session.id).where(Session.id == row.id, *session_validity_conditions(settings, NOW))
    )
    return found is not None


async def test_session_expiring_exactly_now_is_invalid(
    db_session: AsyncSession, settings: Settings
) -> None:
    created = NOW - timedelta(days=1)
    assert not await _valid(db_session, settings, expires_at=NOW, created_at=created)


async def test_session_expiring_one_second_later_is_valid(
    db_session: AsyncSession, settings: Settings
) -> None:
    created = NOW - timedelta(days=1)
    assert await _valid(
        db_session, settings, expires_at=NOW + timedelta(seconds=1), created_at=created
    )


async def test_session_just_under_the_max_age_is_valid(
    db_session: AsyncSession, settings: Settings
) -> None:
    created = NOW - timedelta(days=settings.session_max_days) + timedelta(seconds=1)
    assert await _valid(
        db_session, settings, expires_at=NOW + timedelta(days=1), created_at=created
    )


async def test_session_exactly_at_or_over_the_max_age_is_invalid(
    db_session: AsyncSession, settings: Settings
) -> None:
    exact = NOW - timedelta(days=settings.session_max_days)
    assert not await _valid(
        db_session, settings, expires_at=NOW + timedelta(days=1), created_at=exact
    )
    over = exact - timedelta(seconds=1)
    assert not await _valid(
        db_session, settings, expires_at=NOW + timedelta(days=1), created_at=over
    )


async def test_max_age_follows_the_setting(db_session: AsyncSession, settings: Settings) -> None:
    settings.session_max_days = 2
    created = NOW - timedelta(days=3)
    assert not await _valid(
        db_session, settings, expires_at=NOW + timedelta(days=1), created_at=created
    )
