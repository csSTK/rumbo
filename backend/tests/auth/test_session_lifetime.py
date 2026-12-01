"""Absolute session lifetime and sign-out on all devices (rumbo-d9v.9)."""

from datetime import UTC, datetime, timedelta

from httpx import AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import Session, User
from rumbo.common.auth import SESSION_TTL
from rumbo.config import Settings
from tests.auth.conftest import FakeMailer, sign_in


async def _age(db: AsyncSession, days: float, *, last_seen_days: float = 0) -> None:
    """Make the (only) session `days` old, last used `last_seen_days` ago."""
    now = datetime.now(UTC)
    await db.execute(
        update(Session).values(
            created_at=now - timedelta(days=days),
            last_seen_at=now - timedelta(days=last_seen_days),
            expires_at=now + SESSION_TTL,
        )
    )


async def test_default_max_age_is_90_days(settings: Settings) -> None:
    assert settings.session_max_days == 90


async def test_session_older_than_the_max_age_is_refused_even_if_used_daily(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    await _age(db_session, 89)
    assert (await auth_client.get("/api/auth/me")).status_code == 200
    await _age(db_session, 91)  # still "recently used" and not expired by the sliding window
    assert (await auth_client.get("/api/auth/me")).status_code == 401


async def test_max_age_follows_the_setting(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession, settings: Settings
) -> None:
    settings.session_max_days = 2
    await sign_in(auth_client, mailer)
    await _age(db_session, 1)
    assert (await auth_client.get("/api/auth/me")).status_code == 200
    await _age(db_session, 3)
    assert (await auth_client.get("/api/auth/me")).status_code == 401


async def test_sliding_extension_never_goes_past_the_absolute_end(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    await _age(db_session, 80, last_seen_days=2)  # due for a refresh
    assert (await auth_client.get("/api/auth/me")).status_code == 200
    row = await db_session.scalar(select(Session))
    assert row is not None
    await db_session.refresh(row)
    assert row.expires_at <= row.created_at + timedelta(days=90, seconds=1)
    assert row.expires_at > datetime.now(UTC) + timedelta(days=9)  # about 10 days left, not 30


async def test_logout_all_deletes_every_session_of_the_user_only(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer, "a@example.com")
    phone = AsyncClient(transport=auth_client._transport, base_url="https://app.test")  # type: ignore[attr-defined]
    async with phone:
        await sign_in(phone, mailer, "a@example.com")
        other = AsyncClient(transport=auth_client._transport, base_url="https://app.test")  # type: ignore[attr-defined]
        async with other:
            await sign_in(other, mailer, "b@example.com")
            assert await db_session.scalar(select(func.count()).select_from(Session)) == 3

            csrf = auth_client.cookies["__Host-rumbo_csrf"]
            r = await auth_client.post("/api/auth/logout-all", headers={"X-CSRF-Token": csrf})
            assert r.status_code == 204
            cleared = " ".join(r.headers.get_list("set-cookie"))
            assert "rumbo_session=" in cleared and "Max-Age=0" in cleared

            assert (await auth_client.get("/api/auth/me")).status_code == 401
            assert (await phone.get("/api/auth/me")).status_code == 401
            assert (await other.get("/api/auth/me")).status_code == 200
    users = {u.email: u.id for u in (await db_session.scalars(select(User))).all()}
    left = (await db_session.scalars(select(Session.user_id))).all()
    assert list(left) == [users["b@example.com"]]


async def test_logout_all_needs_a_session_and_the_csrf_token(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    assert (
        await auth_client.post("/api/auth/logout-all", headers={"X-CSRF-Token": "x"})
    ).status_code == 401
    await sign_in(auth_client, mailer)
    assert (await auth_client.post("/api/auth/logout-all")).status_code == 403
    assert (
        await auth_client.post("/api/auth/logout-all", headers={"X-CSRF-Token": "wrong"})
    ).status_code == 403
    assert await db_session.scalar(select(func.count()).select_from(Session)) == 1
