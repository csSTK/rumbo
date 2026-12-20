"""A successful sign-in ends the session the request's own cookie names, with its push rows."""

from collections.abc import AsyncIterator

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import Session, User
from rumbo.common.auth import SESSION_COOKIE, hash_token
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.main import create_app
from rumbo.notifications.models import NativePushSubscription, PushSubscription
from tests.auth.conftest import FakeMailer, sign_in


def _other_browser(app: FastAPI) -> AsyncClient:
    return AsyncClient(
        transport=ASGITransport(app=app, client=("198.51.100.7", 1)), base_url="https://app.test"
    )


async def _session_of(db: AsyncSession, client: AsyncClient) -> Session | None:
    token = client.cookies.get(SESSION_COOKIE)
    assert token
    return await db.scalar(
        select(Session)
        .where(Session.session_hash == hash_token(token))
        .execution_options(populate_existing=True)
    )


async def _add_push(db: AsyncSession, session: Session, tag: str) -> None:
    db.add(
        PushSubscription(
            user_id=session.user_id,
            session_id=session.id,
            endpoint=f"https://push.example/{tag}",
            p256dh="k",
            auth="a",
        )
    )
    db.add(
        NativePushSubscription(
            user_id=session.user_id, session_id=session.id, platform="android", token=f"tok-{tag}"
        )
    )
    await db.commit()


async def _push_rows(db: AsyncSession, session_id: object) -> int:
    web = await db.scalar(
        select(func.count())
        .select_from(PushSubscription)
        .where(PushSubscription.session_id == session_id)
    )
    native = await db.scalar(
        select(func.count())
        .select_from(NativePushSubscription)
        .where(NativePushSubscription.session_id == session_id)
    )
    return (web or 0) + (native or 0)


async def _signed_in_a(
    client: AsyncClient, mailer: FakeMailer, db: AsyncSession
) -> tuple[Session, str]:
    await sign_in(client, mailer, "a@example.com")
    old = await _session_of(db, client)
    assert old is not None
    await _add_push(db, old, "a")
    return old, client.cookies[SESSION_COOKIE]


async def _is_gone(db: AsyncSession, old: Session) -> bool:
    return (
        await db.scalar(
            select(func.count())
            .select_from(Session)
            .where(Session.id == old.id)
            .execution_options(populate_existing=True)
        )
    ) == 0


async def test_link_sign_in_of_another_user_ends_the_old_session_and_its_push_rows(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    old, old_token = await _signed_in_a(auth_client, mailer, db_session)
    old_id = old.id
    await sign_in(auth_client, mailer, "b@example.com")
    assert await _is_gone(db_session, old)
    assert await _push_rows(db_session, old_id) == 0
    assert auth_client.cookies[SESSION_COOKIE] != old_token
    assert (await auth_client.get("/api/auth/me")).json()["email"] == "b@example.com"
    # The old cookie value no longer works anywhere.
    async with _other_browser(auth_client._transport.app) as stale:  # type: ignore[attr-defined]
        stale.cookies.set(SESSION_COOKIE, old_token)
        assert (await stale.get("/api/auth/me")).status_code == 401


async def test_same_user_signing_in_again_ends_their_old_session_but_not_other_devices(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession, app: FastAPI
) -> None:
    old, _ = await _signed_in_a(auth_client, mailer, db_session)
    async with _other_browser(app) as phone:
        await sign_in(phone, mailer, "a@example.com")
        phone_session = await _session_of(db_session, phone)
        assert phone_session is not None
        await _add_push(db_session, phone_session, "phone")
        phone_id = phone_session.id
    await sign_in(auth_client, mailer, "a@example.com")
    assert await _is_gone(db_session, old)
    assert await _push_rows(db_session, phone_id) == 1 + 1
    assert await db_session.get(Session, phone_id) is not None


async def test_code_sign_in_on_the_requesting_device_ends_its_old_session(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession, app: FastAPI
) -> None:
    old, _ = await _signed_in_a(auth_client, mailer, db_session)
    old_id = old.id
    r = await auth_client.post("/api/auth/link", json={"email": "b@example.com"})
    assert r.status_code == 202
    token = mailer.last_token()
    async with _other_browser(app) as other:
        # The other browser is signed in as C and only displays the code.
        await sign_in(other, mailer, "c@example.com")
        c_session = await _session_of(db_session, other)
        assert c_session is not None
        shown = await other.post("/api/auth/verify", json={"token": token})
        assert shown.status_code == 200
        assert await db_session.get(Session, c_session.id) is not None
        assert (await other.get("/api/auth/me")).json()["email"] == "c@example.com"
    code = shown.json()["code"]
    assert await db_session.get(Session, old_id) is not None  # still there until the code is typed
    r = await auth_client.post("/api/auth/code", json={"code": code})
    assert r.status_code == 204
    assert await _is_gone(db_session, old)
    assert await _push_rows(db_session, old_id) == 0
    assert (await auth_client.get("/api/auth/me")).json()["email"] == "b@example.com"


async def test_sign_in_anyway_on_another_browser_ends_that_browsers_old_session(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession, app: FastAPI
) -> None:
    await auth_client.post("/api/auth/link", json={"email": "b@example.com"})
    token = mailer.last_token()
    async with _other_browser(app) as other:
        await sign_in(other, mailer, "c@example.com")
        c_session = await _session_of(db_session, other)
        assert c_session is not None
        await _add_push(db_session, c_session, "c")
        c_id = c_session.id
        r = await other.post("/api/auth/verify", json={"token": token, "force": True})
        assert r.status_code == 204
        assert await db_session.get(Session, c_id) is None
        assert await _push_rows(db_session, c_id) == 0
        assert (await other.get("/api/auth/me")).json()["email"] == "b@example.com"


async def test_a_wrong_code_leaves_the_signed_in_session_alone(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession, app: FastAPI
) -> None:
    old, _ = await _signed_in_a(auth_client, mailer, db_session)
    old_id = old.id
    await auth_client.post("/api/auth/link", json={"email": "b@example.com"})
    token = mailer.last_token()
    async with _other_browser(app) as other:
        code = (await other.post("/api/auth/verify", json={"token": token})).json()["code"]
    wrong = f"{(int(code) + 1) % 10**6:06d}"
    r = await auth_client.post("/api/auth/code", json={"code": wrong})
    assert r.status_code == 400
    assert await db_session.get(Session, old_id) is not None
    assert await _push_rows(db_session, old_id) == 2
    assert (await auth_client.get("/api/auth/me")).json()["email"] == "a@example.com"


async def test_a_used_or_unknown_link_leaves_the_signed_in_session_alone(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    old, _ = await _signed_in_a(auth_client, mailer, db_session)
    old_id = old.id
    used = mailer.last_token()  # consumed by the sign-in above
    for token in (used, "nonsense-token"):
        r = await auth_client.post("/api/auth/verify", json={"token": token})
        assert r.status_code == 400
    assert await db_session.get(Session, old_id) is not None
    assert await _push_rows(db_session, old_id) == 2


async def test_a_garbage_or_expired_session_cookie_does_not_break_sign_in(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    other = Session  # keep the import used for the count below
    await sign_in(auth_client, mailer, "a@example.com")
    before = await db_session.scalar(select(func.count()).select_from(other))
    auth_client.cookies.set(SESSION_COOKIE, "garbage-not-a-session", domain="app.test")
    await sign_in(auth_client, mailer, "b@example.com")
    assert (await auth_client.get("/api/auth/me")).json()["email"] == "b@example.com"
    # Nobody else's session was touched.
    assert await db_session.scalar(select(func.count()).select_from(other)) == (before or 0) + 1


async def test_an_expired_session_cookie_is_not_used_to_end_anything(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    from datetime import UTC, datetime, timedelta

    old, _ = await _signed_in_a(auth_client, mailer, db_session)
    old_id = old.id
    old.expires_at = datetime.now(UTC) - timedelta(minutes=1)
    await db_session.commit()
    await sign_in(auth_client, mailer, "b@example.com")
    assert await db_session.get(Session, old_id) is not None
    assert (await auth_client.get("/api/auth/me")).json()["email"] == "b@example.com"


async def test_sign_in_never_ends_other_sessions_of_the_same_user_found_by_user_id(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession, app: FastAPI
) -> None:
    await sign_in(auth_client, mailer, "a@example.com")
    user = await db_session.scalar(select(User).where(User.email == "a@example.com"))
    assert user is not None
    async with _other_browser(app) as fresh:
        # No cookie at all: signing in as A elsewhere ends nothing.
        await sign_in(fresh, mailer, "a@example.com")
    n = await db_session.scalar(
        select(func.count()).select_from(Session).where(Session.user_id == user.id)
    )
    assert n == 2


@pytest.fixture
async def dev_app(db_session: AsyncSession) -> AsyncIterator[AsyncClient]:
    app = create_app()

    async def override_session() -> AsyncIterator[AsyncSession]:
        yield db_session

    app.dependency_overrides[get_session] = override_session
    app.dependency_overrides[get_settings] = lambda: Settings(
        database_url="postgresql+asyncpg://x:x@localhost/x",
        secret_key="test-secret",  # type: ignore[arg-type]  # noqa: S106
        public_app_url="http://localhost",
        cookie_secure=False,
        dev_login=True,
    )
    async with AsyncClient(
        transport=ASGITransport(app=app, client=("203.0.113.9", 1234)),
        base_url="http://localhost",
    ) as c:
        yield c


async def test_dev_login_ends_the_old_session_and_its_push_rows(
    dev_app: AsyncClient, db_session: AsyncSession
) -> None:
    assert (
        await dev_app.post("/api/auth/dev-login", json={"email": "a@example.com"})
    ).status_code == 204
    old = await _session_of(db_session, dev_app)
    assert old is not None
    await _add_push(db_session, old, "dev")
    old_id = old.id
    assert (
        await dev_app.post("/api/auth/dev-login", json={"email": "b@example.com"})
    ).status_code == 204
    assert await db_session.get(Session, old_id) is None
    assert await _push_rows(db_session, old_id) == 0
    assert (await dev_app.get("/api/auth/me")).json()["email"] == "b@example.com"
