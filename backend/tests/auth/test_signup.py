"""Users are created on a verified sign-in, not when a link is requested; optional allowlist and
an instance-wide hourly cap on login mails (rumbo-d9v.4)."""

import asyncio
import uuid
from datetime import UTC, datetime, timedelta

from alembic import command
from alembic.config import Config
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import MagicLinkToken, User
from rumbo.auth.service import get_or_create_user
from rumbo.common.auth import hash_token
from rumbo.config import Settings
from rumbo.trips.models import Trip, TripInvite
from tests.auth.conftest import FakeMailer
from tests.helpers.migrations import BACKEND_DIR, _run


async def _users(db: AsyncSession) -> int:
    return await db.scalar(select(func.count()).select_from(User)) or 0


async def _link(client: AsyncClient, email: str):  # type: ignore[no-untyped-def]
    return await client.post("/api/auth/link", json={"email": email})


async def test_requesting_a_link_creates_no_user_until_verify(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    assert (await _link(auth_client, "New@Example.com")).status_code == 202
    assert await _users(db_session) == 0
    row = await db_session.scalar(select(MagicLinkToken))
    assert row is not None and row.email == "new@example.com" and row.user_id is None
    r = await auth_client.post("/api/auth/verify", json={"token": mailer.last_token()})
    assert r.status_code == 204
    assert await _users(db_session) == 1
    me = await auth_client.get("/api/auth/me")
    assert me.status_code == 200 and me.json()["email"] == "new@example.com"


async def test_known_user_signs_in_to_the_same_account(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    user = await get_or_create_user(db_session, "known@example.com")
    await db_session.commit()
    await _link(auth_client, "known@example.com")
    r = await auth_client.post("/api/auth/verify", json={"token": mailer.last_token()})
    assert r.status_code == 204
    assert await _users(db_session) == 1
    assert (await auth_client.get("/api/auth/me")).json()["id"] == str(user.id)


async def test_unverified_or_expired_link_leaves_no_user(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await _link(auth_client, "ghost@example.com")
    row = await db_session.scalar(select(MagicLinkToken))
    assert row is not None
    row.expires_at = datetime.now(UTC) - timedelta(seconds=1)
    await db_session.commit()
    r = await auth_client.post("/api/auth/verify", json={"token": mailer.last_token()})
    assert r.status_code == 400 and r.json()["code"] == "invalid_link"
    assert await _users(db_session) == 0


async def test_links_issued_before_the_change_still_work(
    auth_client: AsyncClient, db_session: AsyncSession
) -> None:
    user = await get_or_create_user(db_session, "old@example.com")
    db_session.add(
        MagicLinkToken(
            user_id=user.id,
            token_hash=hash_token("legacy-token"),
            expires_at=datetime.now(UTC) + timedelta(minutes=5),
        )
    )
    await db_session.commit()
    r = await auth_client.post("/api/auth/verify", json={"token": "legacy-token"})
    assert r.status_code == 204
    assert (await auth_client.get("/api/auth/me")).json()["email"] == "old@example.com"


async def test_open_signup_when_the_allowlist_is_empty(
    auth_client: AsyncClient, mailer: FakeMailer, settings: Settings
) -> None:
    assert settings.signup_allowed_emails == ""
    await _link(auth_client, "anyone@example.org")
    assert [m["to"] for m in mailer.sent] == ["anyone@example.org"]


async def test_allowlist_limits_new_signups_without_changing_the_answer(
    auth_client: AsyncClient, mailer: FakeMailer, settings: Settings, db_session: AsyncSession
) -> None:
    settings.signup_allowed_emails = " Friend@Example.com , @corp.example ,"
    allowed = await _link(auth_client, "friend@example.com")
    blocked = await _link(auth_client, "stranger@example.org")
    assert allowed.status_code == blocked.status_code == 202
    assert allowed.content == blocked.content
    assert [m["to"] for m in mailer.sent] == ["friend@example.com"]
    assert await db_session.scalar(select(func.count()).select_from(MagicLinkToken)) == 1


async def test_allowlist_domain_entry_matches_that_domain_only(
    auth_client: AsyncClient, mailer: FakeMailer, settings: Settings
) -> None:
    settings.signup_allowed_emails = "@corp.example"
    for email in (
        "a@corp.example",
        "b@sub.corp.example",
        "c@evilcorp.example",
        "corp.example@x.io",
    ):
        await _link(auth_client, email)
    assert [m["to"] for m in mailer.sent] == ["a@corp.example"]


async def test_allowlist_never_locks_out_existing_users(
    auth_client: AsyncClient, mailer: FakeMailer, settings: Settings, db_session: AsyncSession
) -> None:
    await get_or_create_user(db_session, "old@example.org")
    await db_session.commit()
    settings.signup_allowed_emails = "someone@example.com"
    await _link(auth_client, "old@example.org")
    assert [m["to"] for m in mailer.sent] == ["old@example.org"]


async def test_pending_trip_invite_allows_signup_for_the_invited_email(
    auth_client: AsyncClient, mailer: FakeMailer, settings: Settings, db_session: AsyncSession
) -> None:
    settings.signup_allowed_emails = "someone@example.com"
    owner = await get_or_create_user(db_session, "owner@example.com")
    trip = Trip(title="T", travel_style="road_trip")
    db_session.add(trip)
    await db_session.flush()
    db_session.add(
        TripInvite(
            trip_id=trip.id, email="guest@example.org", role="editor", invited_by_user_id=owner.id
        )
    )
    db_session.add(
        TripInvite(
            trip_id=trip.id,
            email="declined@example.org",
            role="editor",
            status="declined",
            invited_by_user_id=owner.id,
        )
    )
    await db_session.commit()
    await _link(auth_client, "guest@example.org")
    await _link(auth_client, "declined@example.org")
    assert [m["to"] for m in mailer.sent] == ["guest@example.org"]


async def test_instance_wide_hourly_cap_on_login_mails(
    auth_client: AsyncClient, mailer: FakeMailer, settings: Settings, db_session: AsyncSession
) -> None:
    settings.magic_link_hourly_limit = 3
    codes = [(await _link(auth_client, f"u{i}@example.com")).status_code for i in range(5)]
    assert set(codes) == {202}
    assert len(mailer.sent) == 3
    assert await db_session.scalar(select(func.count()).select_from(MagicLinkToken)) == 3


async def test_mail_cap_is_charged_for_not_allowed_addresses_too(
    auth_client: AsyncClient, mailer: FakeMailer, settings: Settings
) -> None:
    settings.signup_allowed_emails = "@corp.example"
    settings.magic_link_hourly_limit = 2
    for email in ("x@example.org", "y@example.org", "in@corp.example"):
        assert (await _link(auth_client, email)).status_code == 202
    # The two probes used up the cap, so the allowed address gets no mail: a known or allowed
    # address cannot be told apart from a rejected one by whether the next mail arrives.
    assert mailer.sent == []


def test_new_settings_default_to_open_and_generous() -> None:
    s = Settings(database_url="postgresql+asyncpg://x:x@localhost/x")
    assert s.signup_allowed_emails == ""
    assert s.magic_link_hourly_limit == 300


def test_magic_link_email_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    q = (
        "SELECT column_name || ':' || is_nullable FROM information_schema.columns "
        "WHERE table_name = 'magic_link_tokens' AND column_name IN ('email', 'user_id') ORDER BY 1"
    )
    command.upgrade(config, "0055")
    assert asyncio.run(_run(url, q)) == ["user_id:NO"]
    command.upgrade(config, "0056")
    assert asyncio.run(_run(url, q)) == ["email:YES", "user_id:YES"]
    command.downgrade(config, "0055")
    assert asyncio.run(_run(url, q)) == ["user_id:NO"]
