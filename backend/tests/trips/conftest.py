import uuid
from collections.abc import AsyncIterator

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth import service as auth_service
from rumbo.common.auth import CSRF_COOKIE, CSRF_COOKIE_HOST, CSRF_HEADER
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.main import create_app
from rumbo.trips import invites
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

    def __init__(
        self,
        client: AsyncClient,
        email: str,
        app: object = None,
        db: AsyncSession | None = None,
    ) -> None:
        self.client = client
        self.app = app
        self.email = email
        self.db = db

    def _headers(self) -> dict[str, str]:
        return {
            CSRF_HEADER: self.client.cookies.get(CSRF_COOKIE_HOST)
            or self.client.cookies.get(CSRF_COOKIE)
            or ""
        }

    async def get(self, url: str):  # type: ignore[no-untyped-def]
        return await self.client.get(url)

    async def post(self, url: str, json: object = None):  # type: ignore[no-untyped-def]
        return await self.client.post(url, json=json, headers=self._headers())

    async def patch(self, url: str, json: object = None):  # type: ignore[no-untyped-def]
        return await self.client.patch(url, json=json, headers=self._headers())

    async def delete(self, url: str):  # type: ignore[no-untyped-def]
        return await self.client.delete(url, headers=self._headers())

    async def invite(self, trip_id: str, email: str, role: str):  # type: ignore[no-untyped-def]
        """Invite `email` and have them accept straight away (a plain member for the test).
        Returns the invite response. Tests of the invite flow itself post to the API directly."""
        r = await self.post(f"/api/trips/{trip_id}/members", {"email": email, "role": role})
        if r.status_code == 201 and self.db is not None:
            invitee = await auth_service.get_or_create_user(self.db, email.strip().lower())
            await invites.accept(self.db, invitee, uuid.UUID(r.json()["id"]))
        return r


@pytest.fixture
async def make_actor(
    app: FastAPI, db_session: AsyncSession, settings: Settings, mailer: FakeMailer
):  # type: ignore[no-untyped-def]
    """Factory: `await make_actor("x@example.com")` -> signed-in Actor with its own cookie jar.

    The first actor of a test uses the shared `app`; every further actor gets a fresh app, so an
    override set on one actor's `actor.app` never reaches another actor."""
    clients: list[AsyncClient] = []
    made = 0

    async def factory(email: str) -> Actor:
        nonlocal made
        actor_app = app if made == 0 else create_app()
        made += 1
        client = _client(actor_app, db_session, settings)
        await client.__aenter__()
        clients.append(client)
        await sign_in(client, mailer, email)
        return Actor(client, email, actor_app, db_session)

    yield factory
    for c in clients:
        await c.__aexit__(None, None, None)
