"""Whether a link request keeps the browser's login nonce is decided by the cookie's own
signature, never by the database (rumbo-vsk.154)."""

import time
from datetime import UTC, datetime, timedelta

import pytest
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import MagicLinkToken, User
from rumbo.common.auth import hash_token
from rumbo.config import Settings
from tests.auth.conftest import FakeMailer

NONCE_COOKIE = "__Host-rumbo_login_nonce"
LEGACY_NONCE_COOKIE = "rumbo_login_nonce"
BARE = "B" * 43


async def _ask(
    client: AsyncClient, email: str = "known@example.com", cookie: str | None = None
) -> tuple[str, list[str]]:
    """Request a link and return the nonce cookie's value and attributes. `cookie` replaces
    whatever the browser holds."""
    if cookie is not None:
        client.cookies.clear()
        client.cookies.set(NONCE_COOKIE, cookie, path="/")
    r = await client.post("/api/auth/link", json={"email": email})
    assert r.status_code == 202
    header = next(c for c in r.headers.get_list("set-cookie") if c.startswith(NONCE_COOKIE))
    first, *attributes = header.split(";")
    return first.split("=", 1)[1], sorted(a.strip().lower() for a in attributes)


def _nonce(value: str) -> str:
    return value.split(".")[0]


def _clock(monkeypatch: pytest.MonkeyPatch, offset: timedelta) -> None:
    now = time.time() + offset.total_seconds()
    monkeypatch.setattr("rumbo.auth.nonce._now", lambda: now)


@pytest.fixture
async def restricted(settings: Settings, db_session: AsyncSession) -> None:
    db_session.add(User(email="known@example.com"))
    await db_session.flush()
    settings.signup_allowed_emails = "@corp.example"


async def test_a_second_request_keeps_the_nonce_for_known_and_unknown_addresses_alike(
    auth_client: AsyncClient, mailer: FakeMailer, restricted: None
) -> None:
    shapes = []
    for email in ("known@example.com", "stranger@example.org"):
        auth_client.cookies.clear()
        first, _ = await _ask(auth_client, email)
        second, attributes = await _ask(auth_client, email)
        shapes.append((_nonce(second) == _nonce(first), attributes))
    assert shapes[0] == shapes[1]
    assert shapes[0][0] is True
    assert len(mailer.sent) == 2  # only the known address got mail


async def test_the_first_link_still_signs_in_after_later_requests_spread_over_the_ttl(
    auth_client: AsyncClient,
    mailer: FakeMailer,
    restricted: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _clock(monkeypatch, timedelta(minutes=-18))
    first, _ = await _ask(auth_client)
    token = mailer.last_token()
    _clock(monkeypatch, timedelta(minutes=-9))
    second, _ = await _ask(auth_client, "stranger@example.org")
    _clock(monkeypatch, timedelta())
    third, _ = await _ask(auth_client, "stranger@example.org")
    assert _nonce(first) == _nonce(second) == _nonce(third)
    assert len({first, second, third}) == 3  # each answer re-issues it with a fresh time
    r = await auth_client.post("/api/auth/verify", json={"token": token})
    assert r.status_code == 204


async def test_a_signed_cookie_older_than_the_link_ttl_is_replaced(
    auth_client: AsyncClient, mailer: FakeMailer, monkeypatch: pytest.MonkeyPatch
) -> None:
    _clock(monkeypatch, timedelta(minutes=-16))
    old, _ = await _ask(auth_client)
    _clock(monkeypatch, timedelta())
    new, _ = await _ask(auth_client, cookie=old)
    assert _nonce(new) != _nonce(old)


@pytest.mark.parametrize("part", ["nonce", "time", "signature", "missing"])
async def test_a_tampered_or_unsigned_cookie_is_replaced(
    auth_client: AsyncClient, mailer: FakeMailer, part: str
) -> None:
    issued, _ = await _ask(auth_client)  # its link row is live
    nonce, at, signature = issued.split(".")
    forged = {
        "nonce": f"{BARE}.{at}.{signature}",
        "time": f"{nonce}.{int(at) + 1}.{signature}",
        "signature": f"{nonce}.{at}.{'0' * len(signature)}",
        "missing": nonce,
    }[part]
    new, _ = await _ask(auth_client, cookie=forged)
    assert _nonce(new) not in (nonce, BARE)


async def test_the_database_holds_only_the_hash_of_the_nonce_part(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    value, _ = await _ask(auth_client)
    nonce, at, signature = value.split(".")
    assert at.isdigit() and len(signature) == 64
    row = await db_session.scalar(
        MagicLinkToken.__table__.select().with_only_columns(MagicLinkToken.nonce_hash)
    )
    assert row == hash_token(nonce)


async def test_after_a_sign_in_the_next_request_gets_a_new_nonce(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    before, _ = await _ask(auth_client)
    r = await auth_client.post("/api/auth/verify", json={"token": mailer.last_token()})
    assert r.status_code == 204
    after, _ = await _ask(auth_client)
    assert _nonce(after) != _nonce(before)


@pytest.mark.parametrize("way", ["link", "code"])
async def test_a_bare_nonce_cookie_from_the_previous_version_still_signs_in(
    auth_client: AsyncClient, db_session: AsyncSession, way: str
) -> None:
    db_session.add(
        MagicLinkToken(
            email="old@example.com",
            token_hash=hash_token("mailed-before-deploy"),
            expires_at=datetime.now(UTC) + timedelta(minutes=5),
            nonce_hash=hash_token(BARE),
        )
    )
    await db_session.flush()
    body: dict[str, object] = {"token": "mailed-before-deploy"}
    if way == "code":
        opened = await auth_client.post("/api/auth/verify", json=body)
        body = {"code": opened.json()["code"]}
    auth_client.cookies.set(NONCE_COOKIE, BARE, path="/")
    path = "/api/auth/code" if way == "code" else "/api/auth/verify"
    assert (await auth_client.post(path, json=body)).status_code == 204


async def test_a_kept_cookie_without_a_link_row_is_charged_to_the_instance_wide_code_limit(
    auth_client: AsyncClient,
    mailer: FakeMailer,
    restricted: None,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("rumbo.auth.limits.CODE_INSTANCE_LIMIT", 2)
    await _ask(auth_client, "stranger@example.org")
    statuses = [
        (await auth_client.post("/api/auth/code", json={"code": "000000"})).status_code
        for _ in range(5)
    ]
    assert statuses == [400, 400, 429, 429, 429]
