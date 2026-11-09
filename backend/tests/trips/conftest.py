from collections.abc import AsyncIterator

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.auth import CSRF_COOKIE, CSRF_HEADER
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.main import create_app
from tests.auth.conftest import FakeMailer, mailer, settings, sign_in

# Re-exported so pytest finds the auth fixtures (fake mailer, settings) here.
__all__ = ["mailer", "settings"]


def _client(app: object, db_session: AsyncSession, settings: Settings) -> AsyncClient:
    app.dependency_overrides[get_session] = _override(db_session)  # type: ignore[attr-defined]
    app.dependency_overrides[get_settings] = lambda: settings  # type: ignore[attr-defined]
    return AsyncClient(
        transport=ASGITransport(app=app, client=("203.0.113.9", 1234)),  # type: ignore[arg-type]
        base_url="https://app.test",
    )


def _override(db_session: AsyncSession):  # type: ignore[no-untyped-def]
    async def override_session() -> AsyncIterator[AsyncSession]:
        yield db_session

    return override_session


class Actor:
    """A signed-in client that sends the CSRF header on every request."""

    def __init__(self, client: AsyncClient, email: str, app: object = None) -> None:
        self.client = client
        self.app = app
        self.email = email

    def _headers(self) -> dict[str, str]:
        return {CSRF_HEADER: self.client.cookies.get(CSRF_COOKIE) or ""}

    async def get(self, url: str):  # type: ignore[no-untyped-def]
        return await self.client.get(url)

    async def post(self, url: str, json: object = None):  # type: ignore[no-untyped-def]
        return await self.client.post(url, json=json, headers=self._headers())

    async def patch(self, url: str, json: object = None):  # type: ignore[no-untyped-def]
        return await self.client.patch(url, json=json, headers=self._headers())

    async def delete(self, url: str):  # type: ignore[no-untyped-def]
        return await self.client.delete(url, headers=self._headers())


@pytest.fixture
async def make_actor(db_session: AsyncSession, settings: Settings, mailer: FakeMailer):  # type: ignore[no-untyped-def]
    """Factory: `await make_actor("x@example.com")` -> signed-in Actor with its own cookie jar."""
    clients: list[AsyncClient] = []

    async def factory(email: str) -> Actor:
        app = create_app()
        client = _client(app, db_session, settings)
        await client.__aenter__()
        clients.append(client)
        await sign_in(client, mailer, email)
        return Actor(client, email, app)

    yield factory
    for c in clients:
        await c.__aexit__(None, None, None)
