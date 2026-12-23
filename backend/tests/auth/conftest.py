import re
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.router import get_background_sessionmaker
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.integrations.email import MailError


class FakeMailer:
    def __init__(self) -> None:
        self.sent: list[dict[str, str]] = []
        self.fail = False

    async def send(self, *, to: str, subject: str, text: str, html: str) -> None:
        if self.fail:
            raise MailError("boom")
        self.sent.append({"to": to, "subject": subject, "text": text, "html": html})

    def last_token(self) -> str:
        match = re.search(r"token=([\w-]+)", self.sent[-1]["text"])
        assert match
        return match.group(1)


@pytest.fixture
def mailer(monkeypatch: pytest.MonkeyPatch) -> FakeMailer:
    fake = FakeMailer()
    monkeypatch.setattr("rumbo.auth.service.get_mailer", lambda: fake)
    return fake


@pytest.fixture
def settings() -> Settings:
    return Settings(
        database_url="postgresql+asyncpg://x:x@localhost/x",
        secret_key="test-secret",  # noqa: S106
        public_app_url="https://app.test",
        cookie_secure=True,
        dev_login=False,
    )


def share_session_with_background(app: FastAPI) -> None:
    """The login mail runs after the answer on its own session; in tests that must be the one the
    app's `get_session` override yields, where the rolled-back test data lives."""
    session = asynccontextmanager(app.dependency_overrides[get_session])
    app.dependency_overrides[get_background_sessionmaker] = lambda: session


@pytest.fixture
async def auth_client(
    app: FastAPI, db_session: AsyncSession, settings: Settings, mailer: FakeMailer
) -> AsyncIterator[AsyncClient]:
    """HTTPS client (the session cookie is Secure) with DB, settings and mailer replaced."""

    async def override_session() -> AsyncIterator[AsyncSession]:
        yield db_session

    app.dependency_overrides[get_session] = override_session
    app.dependency_overrides[get_settings] = lambda: settings
    share_session_with_background(app)
    async with AsyncClient(
        transport=ASGITransport(app=app, client=("203.0.113.9", 1234)),
        base_url="https://app.test",
    ) as c:
        yield c


async def sign_in(client: AsyncClient, mailer: FakeMailer, email: str = "a@example.com") -> None:
    # Every actor factory signs in through here, on whichever app it built.
    share_session_with_background(client._transport.app)  # type: ignore[attr-defined]
    r = await client.post("/api/auth/link", json={"email": email})
    assert r.status_code == 202
    r = await client.post("/api/auth/verify", json={"token": mailer.last_token()})
    assert r.status_code == 204
