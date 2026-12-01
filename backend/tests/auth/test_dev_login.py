from collections.abc import AsyncIterator

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import CSRF_COOKIE, SESSION_COOKIE
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.main import create_app
from tests.auth.conftest import FakeMailer


def _dev_settings() -> Settings:
    return Settings(
        database_url="postgresql+asyncpg://x:x@localhost/x",
        secret_key="test-secret",  # type: ignore[arg-type]  # noqa: S106
        public_app_url="http://localhost",
        cookie_secure=False,
        dev_login=True,
    )


@pytest.fixture
async def dev_client(db_session: AsyncSession) -> AsyncIterator[AsyncClient]:
    app = create_app()

    async def override_session() -> AsyncIterator[AsyncSession]:
        yield db_session

    app.dependency_overrides[get_session] = override_session
    app.dependency_overrides[get_settings] = _dev_settings
    async with AsyncClient(
        transport=ASGITransport(app=app, client=("203.0.113.9", 1234)),
        base_url="http://localhost",
    ) as c:
        yield c


async def test_dev_login_is_404_when_disabled(auth_client: AsyncClient) -> None:
    r = await auth_client.post("/api/auth/dev-login", json={"email": "a@example.com"})
    assert r.status_code == 404


async def test_config_reports_flag_off_by_default(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    r = await auth_client.get("/api/auth/config")
    assert r.status_code == 200
    assert r.json() == {
        "dev_login": False,
        "transit_plans": False,
        "transit_sources_url": "https://transitous.org/sources",
    }


async def test_config_reports_flag_on(dev_client: AsyncClient) -> None:
    r = await dev_client.get("/api/auth/config")
    assert r.json()["dev_login"] is True


async def test_dev_login_creates_user_sets_cookies_and_me_works(
    dev_client: AsyncClient, db_session: AsyncSession
) -> None:
    r = await dev_client.post("/api/auth/dev-login", json={"email": "New@Example.com"})
    assert r.status_code == 204
    assert dev_client.cookies.get(SESSION_COOKIE)
    assert dev_client.cookies.get(CSRF_COOKIE)
    assert CSRF_COOKIE == "rumbo_csrf"
    assert not dev_client.cookies.get("__Host-rumbo_csrf")
    me = await dev_client.get("/api/auth/me")
    assert me.status_code == 200
    assert me.json()["email"] == "new@example.com"
    users = (await db_session.scalars(select(User))).all()
    assert len(users) == 1


async def test_dev_login_reuses_existing_user(
    dev_client: AsyncClient, db_session: AsyncSession
) -> None:
    await dev_client.post("/api/auth/dev-login", json={"email": "a@example.com"})
    await dev_client.post("/api/auth/dev-login", json={"email": "a@example.com"})
    assert len((await db_session.scalars(select(User))).all()) == 1


async def test_dev_login_rejects_invalid_email(dev_client: AsyncClient) -> None:
    r = await dev_client.post("/api/auth/dev-login", json={"email": "nope"})
    assert r.status_code == 422


async def test_dev_login_is_404_for_bad_bodies_when_disabled(auth_client: AsyncClient) -> None:
    bad = await auth_client.post("/api/auth/dev-login", json={"email": "nope"})
    empty = await auth_client.post("/api/auth/dev-login", json={})
    assert bad.status_code == 404
    assert empty.status_code == 404


async def test_config_reports_transit_plans_with_contact_and_sources_url(
    auth_client: AsyncClient, settings: Settings
) -> None:
    app = auth_client._transport.app  # type: ignore[attr-defined]
    app.dependency_overrides[get_settings] = lambda: settings.model_copy(
        update={"transit_contact": "ops@example.org", "transit_sources_url": "https://t.test/s"}
    )
    r = await auth_client.get("/api/auth/config")
    assert r.json()["transit_plans"] is True
    assert r.json()["transit_sources_url"] == "https://t.test/s"
