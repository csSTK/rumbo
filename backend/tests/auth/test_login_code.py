"""Login links are bound to the requesting browser; any other browser gets a code (rumbo-5oy.2)."""

import hashlib
import logging
from datetime import UTC, datetime, timedelta

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import MagicLinkToken, Session, User
from rumbo.common.auth import hash_token
from rumbo.config import Settings
from tests.auth.conftest import FakeMailer

FIREFOX_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:130.0) Gecko/20100101 Firefox/130.0"
NONCE_COOKIE = "__Host-rumbo_login_nonce"
LEGACY_NONCE_COOKIE = "rumbo_login_nonce"


def _other_browser(app: FastAPI) -> AsyncClient:
    return AsyncClient(
        transport=ASGITransport(app=app, client=("198.51.100.7", 1)), base_url="https://app.test"
    )


async def _request(client: AsyncClient, mailer: FakeMailer, email: str = "a@example.com") -> str:
    r = await client.post(
        "/api/auth/link", json={"email": email}, headers={"User-Agent": FIREFOX_WIN}
    )
    assert r.status_code == 202
    return mailer.last_token()


async def _code_for(other: AsyncClient, token: str) -> str:
    r = await other.post("/api/auth/verify", json={"token": token})
    assert r.status_code == 200
    body = r.json()
    assert body["status"] == "code"
    return str(body["code"])


async def _sessions(db: AsyncSession) -> int:
    return await db.scalar(select(func.count()).select_from(Session)) or 0


async def _row(db: AsyncSession, token: str) -> MagicLinkToken:
    row = await db.scalar(
        select(MagicLinkToken)
        .where(MagicLinkToken.token_hash == hash_token(token))
        .execution_options(populate_existing=True)
    )
    assert row is not None
    return row


async def test_link_with_the_matching_nonce_cookie_signs_in_and_stores_only_its_hash(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    token = await _request(auth_client, mailer)
    nonce = auth_client.cookies[NONCE_COOKIE].split(".")[0]
    row = await _row(db_session, token)
    assert row.nonce_hash == hashlib.sha256(nonce.encode()).hexdigest()
    assert nonce not in (row.nonce_hash, row.token_hash, row.code_hash)
    assert row.device_hint == "Firefox on Windows"
    r = await auth_client.post("/api/auth/verify", json={"token": token})
    assert r.status_code == 204
    assert any(c.startswith("rumbo_session=") for c in r.headers.get_list("set-cookie"))
    assert (await auth_client.get("/api/auth/me")).json()["email"] == "a@example.com"
    assert NONCE_COOKIE not in auth_client.cookies


async def test_nonce_cookie_is_a_host_prefixed_httponly_lax_secure_cookie(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    r = await auth_client.post("/api/auth/link", json={"email": "a@example.com"})
    cookie = next(c for c in r.headers.get_list("set-cookie") if c.startswith(NONCE_COOKIE))
    lowered = cookie.lower()
    assert "httponly" in lowered and "secure" in lowered and "samesite=lax" in lowered
    assert "path=/" in lowered and "path=/api" not in lowered
    assert "domain" not in lowered and "max-age=900" in lowered


async def test_link_opened_without_the_nonce_shows_a_code_and_does_not_sign_in(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession, app: FastAPI
) -> None:
    token = await _request(auth_client, mailer)
    async with _other_browser(app) as other:
        r = await other.post("/api/auth/verify", json={"token": token})
        assert r.status_code == 200
        body = r.json()
        assert body["status"] == "code" and len(body["code"]) == 6 and body["code"].isdigit()
        assert body["device_hint"] == "Firefox on Windows"
        assert datetime.fromisoformat(body["requested_at"]) <= datetime.now(UTC)
        assert not any(c.startswith("rumbo_session=") for c in r.headers.get_list("set-cookie"))
        assert (await other.get("/api/auth/me")).status_code == 401
    row = await _row(db_session, token)
    assert row.used_at is None and await _sessions(db_session) == 0
    assert row.code_hash is not None and body["code"] not in row.code_hash
    assert row.code_expires_at is not None
    assert row.code_expires_at > datetime.now(UTC) + timedelta(minutes=9)


async def test_link_opened_with_another_nonce_shows_a_code(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession, app: FastAPI
) -> None:
    token = await _request(auth_client, mailer)
    async with _other_browser(app) as other:
        await other.post("/api/auth/link", json={"email": "b@example.com"})  # its own nonce
        r = await other.post("/api/auth/verify", json={"token": token})
        assert r.json()["status"] == "code"
        assert (await other.get("/api/auth/me")).status_code == 401
    assert (await _row(db_session, token)).used_at is None


async def test_code_with_the_requesters_nonce_signs_in_once(
    auth_client: AsyncClient, mailer: FakeMailer, app: FastAPI, db_session: AsyncSession
) -> None:
    token = await _request(auth_client, mailer)
    async with _other_browser(app) as other:
        code = await _code_for(other, token)
    assert (await auth_client.get("/api/auth/me")).status_code == 401
    nonce = auth_client.cookies[NONCE_COOKIE]
    r = await auth_client.post("/api/auth/code", json={"code": code})
    assert r.status_code == 204
    assert any(c.startswith("rumbo_session=") for c in r.headers.get_list("set-cookie"))
    assert (await auth_client.get("/api/auth/me")).json()["email"] == "a@example.com"
    assert (await _row(db_session, token)).used_at is not None
    # Reuse fails, also with the nonce cookie put back, and the link itself is spent.
    auth_client.cookies.clear()
    auth_client.cookies.set(NONCE_COOKIE, nonce, path="/")
    again = await auth_client.post("/api/auth/code", json={"code": code})
    assert again.status_code == 400 and again.json()["code"] == "invalid_code"
    assert (await auth_client.post("/api/auth/verify", json={"token": token})).status_code == 400


async def test_code_without_the_nonce_cookie_fails(
    auth_client: AsyncClient, mailer: FakeMailer, app: FastAPI, db_session: AsyncSession
) -> None:
    token = await _request(auth_client, mailer)
    async with _other_browser(app) as other:
        code = await _code_for(other, token)
        r = await other.post("/api/auth/code", json={"code": code})  # the opener has no nonce
        assert r.status_code == 400 and r.json()["code"] == "invalid_code"
        assert "set-cookie" not in r.headers
    assert await _sessions(db_session) == 0
    assert (await _row(db_session, token)).used_at is None


async def test_code_with_a_nonce_from_another_device_fails(
    auth_client: AsyncClient, mailer: FakeMailer, app: FastAPI, db_session: AsyncSession
) -> None:
    token = await _request(auth_client, mailer)
    async with _other_browser(app) as other, _other_browser(app) as third:
        code = await _code_for(other, token)
        await third.post("/api/auth/link", json={"email": "c@example.com"})
        r = await third.post("/api/auth/code", json={"code": code})
        assert r.status_code == 400
    assert await _sessions(db_session) == 0


async def test_code_of_another_token_row_fails(
    auth_client: AsyncClient, mailer: FakeMailer, app: FastAPI, db_session: AsyncSession
) -> None:
    token_a = await _request(auth_client, mailer)
    async with _other_browser(app) as requester_b, _other_browser(app) as opener:
        token_b = await _request(requester_b, mailer, "b@example.com")
        code_a = await _code_for(opener, token_a)
        code_b = await _code_for(opener, token_b)
        # Make the two codes differ for sure, then cross them over.
        crossed = code_a if code_a != code_b else f"{(int(code_a) + 1) % 10**6:06d}"
        r = await requester_b.post("/api/auth/code", json={"code": crossed})
        assert r.status_code == 400
    assert await _sessions(db_session) == 0


async def test_expired_code_fails(
    auth_client: AsyncClient, mailer: FakeMailer, app: FastAPI, db_session: AsyncSession
) -> None:
    token = await _request(auth_client, mailer)
    async with _other_browser(app) as other:
        code = await _code_for(other, token)
    await db_session.execute(
        update(MagicLinkToken).values(code_expires_at=datetime.now(UTC) - timedelta(seconds=1))
    )
    r = await auth_client.post("/api/auth/code", json={"code": code})
    assert r.status_code == 400 and await _sessions(db_session) == 0


async def test_five_wrong_codes_burn_the_row(
    auth_client: AsyncClient, mailer: FakeMailer, app: FastAPI, db_session: AsyncSession
) -> None:
    token = await _request(auth_client, mailer)
    async with _other_browser(app) as other:
        code = await _code_for(other, token)
    wrong = f"{(int(code) + 1) % 10**6:06d}"
    for _ in range(5):
        r = await auth_client.post("/api/auth/code", json={"code": wrong})
        assert r.status_code == 400 and r.json()["code"] == "invalid_code"
    row = await _row(db_session, token)
    assert row.used_at is not None and row.code_attempts == 5
    assert (await auth_client.post("/api/auth/code", json={"code": code})).status_code == 400
    assert await _sessions(db_session) == 0


async def test_the_right_code_still_works_after_four_wrong_ones(
    auth_client: AsyncClient, mailer: FakeMailer, app: FastAPI
) -> None:
    token = await _request(auth_client, mailer)
    async with _other_browser(app) as other:
        code = await _code_for(other, token)
    wrong = f"{(int(code) + 1) % 10**6:06d}"
    for _ in range(4):
        assert (await auth_client.post("/api/auth/code", json={"code": wrong})).status_code == 400
    assert (await auth_client.post("/api/auth/code", json={"code": code})).status_code == 204


async def test_code_endpoint_is_rate_limited_per_ip(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await _request(auth_client, mailer)
    statuses = [
        (await auth_client.post("/api/auth/code", json={"code": "000000"})).status_code
        for _ in range(21)
    ]
    assert statuses[:20] == [400] * 20
    r = await auth_client.post("/api/auth/code", json={"code": "000000"})
    assert r.status_code == 429 and r.headers["Retry-After"] == "3600"


async def test_force_signs_in_the_opening_browser_and_kills_the_pending_code(
    auth_client: AsyncClient, mailer: FakeMailer, app: FastAPI, db_session: AsyncSession
) -> None:
    token = await _request(auth_client, mailer)
    async with _other_browser(app) as other:
        code = await _code_for(other, token)
        r = await other.post("/api/auth/verify", json={"token": token, "force": True})
        assert r.status_code == 204
        assert (await other.get("/api/auth/me")).json()["email"] == "a@example.com"
    assert (await _row(db_session, token)).used_at is not None
    assert (await auth_client.post("/api/auth/code", json={"code": code})).status_code == 400


async def test_legacy_link_without_nonce_hash_signs_in_through_confirm(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    user = User(email="old@example.com")
    db_session.add(user)
    await db_session.flush()
    db_session.add(
        MagicLinkToken(
            user_id=user.id,
            token_hash=hash_token("old-token"),
            expires_at=datetime.now(UTC) + timedelta(minutes=5),
            nonce_hash=None,
        )
    )
    await db_session.flush()
    r = await auth_client.post("/api/auth/verify", json={"token": "old-token"})
    assert r.status_code == 204
    assert (await auth_client.get("/api/auth/me")).json()["email"] == "old@example.com"


async def test_link_request_answers_identically_for_known_unknown_and_not_allowed_addresses(
    auth_client: AsyncClient, mailer: FakeMailer, settings: Settings, db_session: AsyncSession
) -> None:
    db_session.add(User(email="known@example.com"))
    await db_session.flush()
    settings.signup_allowed_emails = "@corp.example"
    responses = [
        await auth_client.post("/api/auth/link", json={"email": email})
        for email in ("known@example.com", "new@corp.example", "stranger@example.org")
    ]
    shapes = []
    for r in responses:
        cookie = next(c for c in r.headers.get_list("set-cookie") if c.startswith(NONCE_COOKIE))
        attrs = sorted(part.strip().lower() for part in cookie.split(";")[1:])
        shapes.append((r.status_code, r.json(), attrs))
    assert shapes[0] == shapes[1] == shapes[2]
    assert len(mailer.sent) == 2  # the not-allowed address got nothing


@pytest.mark.parametrize("path", ["/api/auth/code", "/api/auth/verify"])
async def test_cross_origin_posts_are_refused(
    auth_client: AsyncClient, mailer: FakeMailer, path: str
) -> None:
    token = await _request(auth_client, mailer)
    body = {"code": "123456"} if path.endswith("code") else {"token": token}
    for headers in ({"Origin": "https://evil.example"}, {"Sec-Fetch-Site": "cross-site"}):
        r = await auth_client.post(path, json=body, headers=headers)
        assert r.status_code == 403
        assert not any(c.startswith("rumbo_session=") for c in r.headers.get_list("set-cookie"))


async def test_no_token_nonce_or_code_is_logged(
    auth_client: AsyncClient,
    mailer: FakeMailer,
    app: FastAPI,
    caplog: pytest.LogCaptureFixture,
) -> None:
    caplog.set_level(logging.DEBUG)
    token = await _request(auth_client, mailer)
    cookie = auth_client.cookies[NONCE_COOKIE]
    async with _other_browser(app) as other:
        code = await _code_for(other, token)
    await auth_client.post("/api/auth/code", json={"code": "000000" if code != "000000" else "1"})
    await auth_client.post("/api/auth/code", json={"code": code})
    text = "\n".join(r.getMessage() for r in caplog.records)
    for secret in (token, *cookie.split(".")[::2], code):
        assert secret not in text


async def test_a_second_link_request_from_the_same_browser_keeps_the_first_links_binding(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    first = await _request(auth_client, mailer)
    nonce = auth_client.cookies[NONCE_COOKIE].split(".")[0]
    await _request(auth_client, mailer, "b@example.com")
    assert auth_client.cookies[NONCE_COOKIE].split(".")[0] == nonce
    assert (await auth_client.post("/api/auth/verify", json={"token": first})).status_code == 204


async def test_the_response_carrying_the_code_is_not_cacheable(
    auth_client: AsyncClient, mailer: FakeMailer, app: FastAPI
) -> None:
    token = await _request(auth_client, mailer)
    async with _other_browser(app) as other:
        r = await other.post("/api/auth/verify", json={"token": token})
    assert r.headers["Cache-Control"] == "no-store"


async def test_full_instance_wide_code_limit_answers_alike_with_and_without_a_live_nonce(
    auth_client: AsyncClient, mailer: FakeMailer, app: FastAPI, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("rumbo.auth.limits.CODE_INSTANCE_LIMIT", 3)
    await _request(auth_client, mailer)  # a live nonce
    for _ in range(3):
        assert (
            await auth_client.post("/api/auth/code", json={"code": "000000"})
        ).status_code == 400
    async with _other_browser(app) as stranger:  # no cookie at all
        answers = [
            await auth_client.post("/api/auth/code", json={"code": "000000"}),
            await stranger.post("/api/auth/code", json={"code": "000000"}),
        ]
    assert [r.status_code for r in answers] == [429, 429]
    assert answers[0].json() == answers[1].json()
    assert answers[0].headers["Retry-After"] == answers[1].headers["Retry-After"]


async def test_nonce_cookie_is_plain_and_scoped_to_auth_without_https(
    auth_client: AsyncClient, settings: Settings, mailer: FakeMailer
) -> None:
    settings.cookie_secure = False
    r = await auth_client.post("/api/auth/link", json={"email": "a@example.com"})
    cookies = r.headers.get_list("set-cookie")
    cookie = next(h for h in cookies if h.startswith(LEGACY_NONCE_COOKIE + "="))
    assert "path=/api/auth" in cookie.lower() and "secure" not in cookie.lower()
    assert not any(h.startswith("__Host-") for h in cookies)


@pytest.mark.parametrize("value", ["bare", "signed"])
async def test_the_old_cookie_name_is_ignored_and_cleared_with_https(
    auth_client: AsyncClient, mailer: FakeMailer, value: str
) -> None:
    """A sibling subdomain can plant the old name, with the nonce of a link its owner asked for."""
    token = await _request(auth_client, mailer)  # the attacker's own link
    signed = auth_client.cookies[NONCE_COOKIE]
    planted = signed if value == "signed" else signed.split(".")[0]
    auth_client.cookies.clear()
    auth_client.cookies.set(LEGACY_NONCE_COOKIE, planted, path="/api/auth")

    opened = await auth_client.post("/api/auth/verify", json={"token": token})
    assert opened.status_code == 200
    r = await auth_client.post("/api/auth/code", json={"code": opened.json()["code"]})
    assert r.status_code == 400

    r = await auth_client.post("/api/auth/link", json={"email": "a@example.com"})
    headers = r.headers.get_list("set-cookie")
    assert _set_nonce(headers).split(".")[0] != planted.split(".")[0]
    assert any(
        h.startswith(LEGACY_NONCE_COOKIE + "=") and "max-age=0" in h.lower() for h in headers
    )


@pytest.mark.parametrize(
    ("user_agent", "expected"),
    [
        (FIREFOX_WIN, "Firefox on Windows"),
        (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 "
            "Safari/537.36 Edg/120.0",
            "Edge on Windows",
        ),
        (
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 "
            "Version/17.0 Mobile/15E148 Safari/604.1",
            "Safari on iOS",
        ),
        (
            "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/120.0 Mobile "
            "Safari/537.36",
            "Chrome on Android",
        ),
        ("curl/8.0", None),
        (None, None),
    ],
)
def test_device_hint_names_browser_and_system_only(
    user_agent: str | None, expected: str | None
) -> None:
    from rumbo.auth.service import device_hint

    assert device_hint(user_agent) == expected


async def test_requests_over_the_per_ip_limit_do_not_charge_the_instance_wide_limit(
    auth_client: AsyncClient, mailer: FakeMailer, app: FastAPI, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("rumbo.auth.limits.CODE_INSTANCE_LIMIT", 22)
    await _request(auth_client, mailer)  # live nonce on this IP
    statuses = [
        (await auth_client.post("/api/auth/code", json={"code": "000000"})).status_code
        for _ in range(30)
    ]
    assert statuses.count(429) == 10
    async with _other_browser(app) as requester, _other_browser(app) as opener:
        token = await _request(requester, mailer, "b@example.com")
        code = await _code_for(opener, token)
        assert (await requester.post("/api/auth/code", json={"code": code})).status_code == 204


PLANTED = "A" * 43


def _set_nonce(r_headers: list[str]) -> str:
    cookie = next(c for c in r_headers if c.startswith(NONCE_COOKIE))
    return cookie.split(";")[0].split("=", 1)[1]


async def test_a_planted_nonce_without_a_link_row_is_replaced(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    auth_client.cookies.set(NONCE_COOKIE, PLANTED, path="/")
    r = await auth_client.post("/api/auth/link", json={"email": "a@example.com"})
    assert r.status_code == 202
    assert _set_nonce(r.headers.get_list("set-cookie")) != PLANTED


async def test_link_request_with_a_planted_nonce_answers_identically_for_every_address(
    auth_client: AsyncClient, mailer: FakeMailer, settings: Settings, db_session: AsyncSession
) -> None:
    db_session.add(User(email="known@example.com"))
    await db_session.flush()
    settings.signup_allowed_emails = "@corp.example"
    shapes = []
    for email in ("known@example.com", "new@corp.example", "stranger@example.org"):
        auth_client.cookies.set(NONCE_COOKIE, PLANTED, path="/")
        r = await auth_client.post("/api/auth/link", json={"email": email})
        cookie = next(c for c in r.headers.get_list("set-cookie") if c.startswith(NONCE_COOKIE))
        attrs = sorted(part.strip().lower() for part in cookie.split(";")[1:])
        value = cookie.split(";")[0].split("=", 1)[1]
        assert value != PLANTED
        shapes.append((r.status_code, r.json(), attrs))
    assert shapes[0] == shapes[1] == shapes[2]
