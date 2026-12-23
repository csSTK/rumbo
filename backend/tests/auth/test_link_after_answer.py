"""`POST /api/auth/link` answers before it looks the address up or mails anything, so the response
time does not show which addresses have an account (rumbo-vsk.130)."""

import asyncio
import json
import logging
from collections.abc import Awaitable
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import AsyncClient
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth import service
from rumbo.auth.models import MagicLinkToken
from rumbo.auth.router import get_background_sessionmaker
from rumbo.auth.service import get_or_create_user
from rumbo.integrations.email import MailError
from tests.auth.conftest import FakeMailer
from tests.helpers.bookings import SharedSessionmaker

ADDRESS = "known@example.com"


class BlockingMailer(FakeMailer):
    """Sends only once `release` is set; `started` says a send is under way."""

    def __init__(self) -> None:
        super().__init__()
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def send(self, *, to: str, subject: str, text: str, html: str) -> None:
        self.started.set()
        await self.release.wait()
        await super().send(to=to, subject=subject, text=text, html=html)


class Call:
    """One link request driven at the ASGI level: httpx only returns once the whole app call is
    over, so it cannot show when the answer itself went out."""

    def __init__(self, app: FastAPI, email: str) -> None:
        body = json.dumps({"email": email}).encode()
        scope = {
            "type": "http",
            "asgi": {"version": "3.0"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "https",
            "path": "/api/auth/link",
            "raw_path": b"/api/auth/link",
            "query_string": b"",
            "root_path": "",
            "headers": [(b"host", b"app.test"), (b"content-type", b"application/json")],
            "client": ("203.0.113.9", 1234),
            "server": ("app.test", 443),
        }
        self.answered = asyncio.Event()
        self.status = 0
        requests = iter([{"type": "http.request", "body": body, "more_body": False}])

        async def receive() -> Any:
            return next(requests, {"type": "http.disconnect"})

        async def send(message: Any) -> None:
            if message["type"] == "http.response.start":
                self.status = message["status"]
            elif not message.get("more_body", False):
                self.answered.set()

        self.task = asyncio.ensure_future(app(scope, receive, send))


async def _first_of(*aws: Awaitable[Any]) -> None:
    tasks = [asyncio.ensure_future(a) for a in aws]
    await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)


@pytest.fixture
def blocking(auth_client: AsyncClient, monkeypatch: pytest.MonkeyPatch) -> BlockingMailer:
    fake = BlockingMailer()
    monkeypatch.setattr("rumbo.auth.service.get_mailer", lambda: fake)
    return fake


async def test_answers_before_the_mail_is_sent_and_still_sends_it(
    app: FastAPI, blocking: BlockingMailer, db_session: AsyncSession
) -> None:
    await get_or_create_user(db_session, ADDRESS)
    await db_session.commit()
    call = Call(app, ADDRESS)
    try:
        await _first_of(blocking.started.wait(), call.task)
        assert call.answered.is_set(), "the answer waits for the mail"
        assert call.status == 202
        assert blocking.sent == []
    finally:
        blocking.release.set()
        await call.task
    assert [m["to"] for m in blocking.sent] == [ADDRESS]
    assert await db_session.scalar(select(func.count()).select_from(MagicLinkToken)) == 1


async def test_looks_the_address_up_only_after_the_answer(
    auth_client: AsyncClient, app: FastAPI, monkeypatch: pytest.MonkeyPatch
) -> None:
    seen: list[bool] = []
    real = service.request_magic_link

    async def spy(*args: Any, **kwargs: Any) -> None:
        seen.append(call.answered.is_set())
        await real(*args, **kwargs)

    monkeypatch.setattr(service, "request_magic_link", spy)
    call = Call(app, "stranger@example.org")
    await call.task
    assert seen == [True]


async def test_the_work_after_the_answer_uses_its_own_session(
    auth_client: AsyncClient, app: FastAPI, db_session: AsyncSession, mailer: FakeMailer
) -> None:
    opened: list[str] = []

    class Counting(SharedSessionmaker):
        def __call__(self) -> Any:
            opened.append("background")
            return super().__call__()

    app.dependency_overrides[get_background_sessionmaker] = lambda: Counting(db_session)
    await auth_client.post("/api/auth/link", json={"email": ADDRESS})
    assert opened == ["background"]
    assert len(mailer.sent) == 1


@pytest.mark.parametrize("error", [MailError, RuntimeError])
async def test_a_failure_after_the_answer_is_logged_without_the_address(
    auth_client: AsyncClient,
    mailer: FakeMailer,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
    error: type[Exception],
) -> None:
    async def boom(**kwargs: str) -> None:
        raise error(f"cannot mail {kwargs['to']}")

    monkeypatch.setattr(mailer, "send", boom)
    with caplog.at_level(logging.WARNING, logger="rumbo"):
        r = await auth_client.post("/api/auth/link", json={"email": ADDRESS})
    assert r.status_code == 202
    ours = [x for x in caplog.records if x.name == "rumbo.auth.service"]
    assert ours
    assert ADDRESS not in caplog.text
