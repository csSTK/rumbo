"""The mailed link only opens the sign-in page; the token is used by a POST (rumbo-d9v.8)."""

from datetime import UTC, datetime, timedelta

from httpx import AsyncClient
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import MagicLinkToken, Session
from rumbo.common.auth import hash_token
from tests.auth.conftest import FakeMailer


async def _token(client: AsyncClient, mailer: FakeMailer, email: str = "a@example.com") -> str:
    assert (await client.post("/api/auth/link", json={"email": email})).status_code == 202
    return mailer.last_token()


async def _sessions(db: AsyncSession) -> int:
    return await db.scalar(select(func.count()).select_from(Session)) or 0


async def test_mail_links_to_the_frontend_confirm_page_with_the_token_in_the_fragment(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    token = await _token(auth_client, mailer)
    assert f"https://app.test/login/confirm#token={token}" in mailer.sent[-1]["text"]
    assert "/api/auth/verify" not in mailer.sent[-1]["text"]
    assert "/api/auth/verify" not in mailer.sent[-1]["html"]


async def test_get_verify_does_not_use_the_token_and_forwards_old_links_to_the_page(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    token = await _token(auth_client, mailer)
    for _ in range(2):  # a mail scanner (or a prefetch) following the link twice
        r = await auth_client.get("/api/auth/verify", params={"token": token})
        assert r.status_code == 303
        assert r.headers["location"] == f"https://app.test/login/confirm#token={token}"
        assert "set-cookie" not in r.headers
    assert await _sessions(db_session) == 0
    row = await db_session.scalar(select(MagicLinkToken))
    assert row is not None and row.used_at is None
    assert (await auth_client.post("/api/auth/verify", json={"token": token})).status_code == 204


async def test_post_verify_signs_in_once(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    token = await _token(auth_client, mailer)
    r = await auth_client.post("/api/auth/verify", json={"token": token})
    assert r.status_code == 204
    cookies = r.headers.get_list("set-cookie")
    session_cookie = next(c for c in cookies if c.startswith("rumbo_session="))
    assert "HttpOnly" in session_cookie and "Secure" in session_cookie
    assert any(c.startswith("__Host-rumbo_csrf=") for c in cookies)
    assert (await auth_client.get("/api/auth/me")).json()["email"] == "a@example.com"
    assert await _sessions(db_session) == 1
    auth_client.cookies.clear()
    again = await auth_client.post("/api/auth/verify", json={"token": token})
    assert again.status_code == 400 and again.json()["code"] == "invalid_link"
    assert "set-cookie" not in again.headers


async def test_unknown_and_expired_tokens_are_refused_identically(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    unknown = await auth_client.post("/api/auth/verify", json={"token": "nope"})
    token = await _token(auth_client, mailer)
    await db_session.execute(
        update(MagicLinkToken)
        .where(MagicLinkToken.token_hash == hash_token(token))
        .values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
    )
    expired = await auth_client.post("/api/auth/verify", json={"token": token})
    for r in (unknown, expired):
        assert r.status_code == 400 and r.json()["code"] == "invalid_link"
        assert "set-cookie" not in r.headers
    assert unknown.json() == expired.json()


async def test_post_verify_needs_a_json_token(auth_client: AsyncClient) -> None:
    assert (await auth_client.post("/api/auth/verify", json={})).status_code == 422
    assert (await auth_client.post("/api/auth/verify", json={"token": ""})).status_code == 422
    form = await auth_client.post("/api/auth/verify", data={"token": "x"})
    assert form.status_code == 422  # a cross-site <form> cannot send JSON


async def test_post_verify_refuses_cross_site_requests_and_keeps_the_token(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    token = await _token(auth_client, mailer)
    for headers in (
        {"Origin": "https://evil.example"},
        {"Origin": "null"},
        {"Sec-Fetch-Site": "cross-site"},
    ):
        r = await auth_client.post("/api/auth/verify", json={"token": token}, headers=headers)
        assert r.status_code == 403, headers
        assert "set-cookie" not in r.headers
    assert await _sessions(db_session) == 0
    ok = await auth_client.post(
        "/api/auth/verify",
        json={"token": token},
        headers={"Origin": "https://app.test", "Sec-Fetch-Site": "same-origin"},
    )
    assert ok.status_code == 204


async def test_get_verify_without_token_is_422(auth_client: AsyncClient) -> None:
    assert (await auth_client.get("/api/auth/verify")).status_code == 422
