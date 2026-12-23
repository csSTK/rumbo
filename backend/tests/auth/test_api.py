from datetime import UTC, datetime, timedelta

from httpx import AsyncClient, Response
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import MagicLinkToken, Session, User
from rumbo.common.auth import hash_token
from rumbo.config import Settings
from tests.auth.conftest import FakeMailer, sign_in


async def test_link_returns_202_and_mails_link_for_new_and_known_user(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    new = await auth_client.post("/api/auth/link", json={"email": "New@Example.com"})
    assert new.status_code == 202
    known = await auth_client.post("/api/auth/link", json={"email": "new@example.com"})
    assert known.status_code == 202
    assert new.content == known.content
    assert [m["to"] for m in mailer.sent] == ["new@example.com"] * 2
    assert "https://app.test/login/confirm#token=" in mailer.sent[0]["text"]
    # The account appears when the link is used, not when it is requested.
    assert (await db_session.scalars(select(User))).all() == []
    await auth_client.post("/api/auth/verify", json={"token": mailer.last_token()})
    assert len((await db_session.scalars(select(User))).all()) == 1


async def test_link_stores_only_token_hash(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await auth_client.post("/api/auth/link", json={"email": "a@example.com"})
    token = mailer.last_token()
    row = await db_session.scalar(select(MagicLinkToken))
    assert row is not None
    assert row.token_hash == hash_token(token) != token


async def test_link_response_same_when_mail_fails(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    ok = await auth_client.post("/api/auth/link", json={"email": "a@example.com"})
    mailer.fail = True
    failed = await auth_client.post("/api/auth/link", json={"email": "b@example.com"})
    assert failed.status_code == ok.status_code == 202
    assert failed.content == ok.content


async def test_link_rejects_invalid_or_header_injecting_email(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    for bad in ["nope", "a@example.com\nBcc: x@example.com", ""]:
        r = await auth_client.post("/api/auth/link", json={"email": bad})
        assert r.status_code == 422
    assert mailer.sent == []


async def test_link_rate_limited_per_email_silently(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    codes = [
        (await auth_client.post("/api/auth/link", json={"email": "a@example.com"})).status_code
        for _ in range(10)
    ]
    assert set(codes) == {202}
    assert 0 < len(mailer.sent) < 10


async def test_link_rate_limited_per_ip(auth_client: AsyncClient, mailer: FakeMailer) -> None:
    for i in range(60):
        r = await auth_client.post("/api/auth/link", json={"email": f"u{i}@example.com"})
        assert r.status_code == 202
    assert len(mailer.sent) < 60


async def test_link_rate_limit_counts_one_ipv6_64_as_one_client(
    auth_client: AsyncClient, mailer: FakeMailer, settings: Settings
) -> None:
    settings.trusted_proxies = "203.0.113.9"  # the fixture client is the proxy
    for i in range(21):
        r = await auth_client.post(
            "/api/auth/link",
            json={"email": f"u{i}@example.com"},
            headers={"x-forwarded-for": f"2001:db8:1:2::{i + 1:x}"},
        )
        assert r.status_code == 202
    assert len(mailer.sent) == 20


async def test_requests_over_the_ip_limit_do_not_use_up_an_address_quota(
    auth_client: AsyncClient, mailer: FakeMailer, settings: Settings
) -> None:
    settings.trusted_proxies = "203.0.113.9"  # the fixture client is the proxy

    async def request_from(ip: str, email: str) -> Response:
        return await auth_client.post(
            "/api/auth/link", json={"email": email}, headers={"x-forwarded-for": ip}
        )

    for i in range(20):
        await request_from("198.51.100.1", f"u{i}@example.com")
    refused = [await request_from("198.51.100.1", "victim@example.com") for _ in range(5)]
    mailed_before = len(mailer.sent)

    victim = await request_from("198.51.100.2", "victim@example.com")

    assert {(r.status_code, r.content) for r in [*refused, victim]} == {(202, victim.content)}
    assert mailed_before == 20
    assert [m["to"] for m in mailer.sent[mailed_before:]] == ["victim@example.com"]


async def test_verify_sets_session_cookies(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await auth_client.post("/api/auth/link", json={"email": "a@example.com"})
    r = await auth_client.post("/api/auth/verify", json={"token": mailer.last_token()})
    assert r.status_code == 204
    cookies = r.headers.get_list("set-cookie")
    session_cookie = next(c for c in cookies if c.startswith("rumbo_session="))
    assert "HttpOnly" in session_cookie
    assert "Secure" in session_cookie
    assert "samesite=lax" in session_cookie.lower()
    assert "Max-Age=2592000" in session_cookie
    csrf_cookie = next(c for c in cookies if c.startswith("__Host-rumbo_csrf="))
    assert "HttpOnly" not in csrf_cookie
    assert "Secure" in csrf_cookie
    assert "Path=/" in csrf_cookie
    assert "domain" not in csrf_cookie.lower()
    assert not any(c.startswith("rumbo_csrf=") for c in cookies)
    sessions = (await db_session.scalars(select(Session))).all()
    assert len(sessions) == 1
    raw = auth_client.cookies.get("rumbo_session")
    assert raw and sessions[0].session_hash == hash_token(raw) != raw


async def test_unknown_used_and_expired_tokens_rejected_identically(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    async def verify(token: str):  # type: ignore[no-untyped-def]
        return await auth_client.post("/api/auth/verify", json={"token": token})

    unknown = await verify("nope")

    await auth_client.post("/api/auth/link", json={"email": "a@example.com"})
    used_token = mailer.last_token()
    assert (await verify(used_token)).status_code == 204
    auth_client.cookies.clear()
    used = await verify(used_token)

    await auth_client.post("/api/auth/link", json={"email": "a@example.com"})
    await db_session.execute(
        update(MagicLinkToken)
        .where(MagicLinkToken.token_hash == hash_token(mailer.last_token()))
        .values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
    )
    expired = await verify(mailer.last_token())

    for r in (unknown, used, expired):
        assert r.status_code == unknown.status_code == 400
        assert r.json() == unknown.json()
        assert "set-cookie" not in r.headers
    assert unknown.json()["code"] == "invalid_link"


async def test_verify_without_token_is_rejected(auth_client: AsyncClient) -> None:
    r = await auth_client.get("/api/auth/verify")
    assert r.status_code == 422


async def test_token_expires_after_15_minutes(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await auth_client.post("/api/auth/link", json={"email": "a@example.com"})
    row = await db_session.scalar(select(MagicLinkToken))
    assert row is not None
    delta = row.expires_at - datetime.now(UTC)
    assert timedelta(minutes=14) < delta <= timedelta(minutes=15)


async def test_me_requires_session(auth_client: AsyncClient) -> None:
    r = await auth_client.get("/api/auth/me")
    assert r.status_code == 401
    assert r.json()["code"] == "unauthorized"


async def test_me_rejects_garbage_cookie(auth_client: AsyncClient) -> None:
    auth_client.cookies.set("rumbo_session", "garbage")
    assert (await auth_client.get("/api/auth/me")).status_code == 401


async def test_me_returns_current_user(auth_client: AsyncClient, mailer: FakeMailer) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/auth/me")
    assert r.status_code == 200
    assert r.json()["email"] == "a@example.com"


async def test_expired_session_is_401(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    await db_session.execute(update(Session).values(expires_at=datetime.now(UTC) - timedelta(1)))
    assert (await auth_client.get("/api/auth/me")).status_code == 401


async def test_session_slides_forward_on_use(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    old = datetime.now(UTC) + timedelta(days=10)
    await db_session.execute(
        update(Session).values(expires_at=old, last_seen_at=datetime.now(UTC) - timedelta(days=2))
    )
    r = await auth_client.get("/api/auth/me")
    assert r.status_code == 200
    assert any(c.startswith("rumbo_session=") for c in r.headers.get_list("set-cookie"))
    row = await db_session.scalar(select(Session))
    assert row is not None
    await db_session.refresh(row)
    assert row.expires_at > datetime.now(UTC) + timedelta(days=29)


async def test_logout_without_csrf_header_is_403(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.post("/api/auth/logout")
    assert r.status_code == 403
    r = await auth_client.post("/api/auth/logout", headers={"X-CSRF-Token": "wrong"})
    assert r.status_code == 403
    assert (await auth_client.get("/api/auth/me")).status_code == 200


async def test_logout_without_session_is_401(auth_client: AsyncClient) -> None:
    r = await auth_client.post("/api/auth/logout", headers={"X-CSRF-Token": "x"})
    assert r.status_code == 401


async def test_logout_deletes_session_and_clears_cookies(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    csrf = auth_client.cookies["__Host-rumbo_csrf"]
    r = await auth_client.post("/api/auth/logout", headers={"X-CSRF-Token": csrf})
    assert r.status_code == 204
    assert (await db_session.scalars(select(Session))).all() == []
    assert (await auth_client.get("/api/auth/me")).status_code == 401


def _set_csrf(client: AsyncClient, value: str) -> None:
    for cookie in list(client.cookies.jar):
        if cookie.name == "__Host-rumbo_csrf":
            client.cookies.jar.clear(cookie.domain, cookie.path, cookie.name)
    client.cookies.set("__Host-rumbo_csrf", value)


async def test_foreign_csrf_token_is_rejected_even_when_cookie_matches(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    """Cookie injection (sibling subdomain): attacker sets cookie and header to the same value."""
    await sign_in(auth_client, mailer)
    _set_csrf(auth_client, "attacker-value")
    r = await auth_client.post("/api/auth/logout", headers={"X-CSRF-Token": "attacker-value"})
    assert r.status_code == 403
    assert (await auth_client.get("/api/auth/me")).status_code == 200


async def test_csrf_token_of_another_session_is_rejected(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer, "a@example.com")
    other_csrf = auth_client.cookies["__Host-rumbo_csrf"]
    auth_client.cookies.clear()
    await sign_in(auth_client, mailer, "b@example.com")
    _set_csrf(auth_client, other_csrf)
    r = await auth_client.post("/api/auth/logout", headers={"X-CSRF-Token": other_csrf})
    assert r.status_code == 403


async def test_stale_csrf_cookie_is_reissued_on_safe_request(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    """Sessions from before the binding keep working: GET /me re-issues the bound cookie."""
    await sign_in(auth_client, mailer)
    good = auth_client.cookies["__Host-rumbo_csrf"]
    _set_csrf(auth_client, "old-random-token")
    r = await auth_client.get("/api/auth/me")
    assert r.status_code == 200
    assert f"__Host-rumbo_csrf={good}" in r.headers.get_list("set-cookie")[0]
    _set_csrf(auth_client, good)  # the jar would otherwise hold both domain variants
    r = await auth_client.post("/api/auth/logout", headers={"X-CSRF-Token": good})
    assert r.status_code == 204


async def test_secure_mode_ignores_plain_named_csrf_cookie(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    """A planted plain-named cookie must not satisfy the check once __Host- is in force."""
    await sign_in(auth_client, mailer)
    good = auth_client.cookies["__Host-rumbo_csrf"]
    _set_csrf(auth_client, "attacker-value")
    auth_client.cookies.set("rumbo_csrf", good)
    r = await auth_client.post("/api/auth/logout", headers={"X-CSRF-Token": good})
    assert r.status_code == 403


async def test_logout_clears_host_prefixed_csrf_cookie(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    csrf = auth_client.cookies["__Host-rumbo_csrf"]
    r = await auth_client.post("/api/auth/logout", headers={"X-CSRF-Token": csrf})
    assert any(c.startswith("__Host-rumbo_csrf=") for c in r.headers.get_list("set-cookie"))
