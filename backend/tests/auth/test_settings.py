from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from tests.auth.conftest import FakeMailer, sign_in


async def _csrf_headers(client: AsyncClient) -> dict[str, str]:
    return {"X-CSRF-Token": client.cookies["__Host-rumbo_csrf"]}


async def test_get_me_requires_session(auth_client: AsyncClient) -> None:
    r = await auth_client.get("/api/auth/me")
    assert r.status_code == 401
    assert r.json()["code"] == "unauthorized"


async def test_get_me_returns_defaults_for_new_user(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/auth/me")
    assert r.status_code == 200
    body = r.json()
    assert body["email"] == "a@example.com"
    assert body["display_name"] == ""
    assert body["home_currency"] == "EUR"
    assert body["locale"] == "en"
    assert body["theme"] == "system"


async def test_patch_me_without_csrf_header_is_403(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.patch("/api/me", json={"display_name": "Paul"})
    assert r.status_code == 403
    user = await db_session.scalar(select(User))
    assert user is not None
    assert user.display_name == ""


async def test_patch_me_updates_settings(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.patch(
        "/api/me",
        json={
            "display_name": "Paul",
            "home_currency": "USD",
            "locale": "de",
            "theme": "dark",
        },
        headers=await _csrf_headers(auth_client),
    )
    assert r.status_code == 200
    assert r.json()["display_name"] == "Paul"
    assert r.json()["home_currency"] == "USD"
    assert r.json()["locale"] == "de"
    assert r.json()["theme"] == "dark"
    assert (await auth_client.get("/api/auth/me")).json()["theme"] == "dark"
    user = await db_session.scalar(select(User))
    assert user is not None
    await db_session.refresh(user)
    assert (user.display_name, user.home_currency, user.locale, user.theme) == (
        "Paul",
        "USD",
        "de",
        "dark",
    )


async def test_patch_me_partial_update_keeps_other_fields(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    headers = await _csrf_headers(auth_client)
    await auth_client.patch("/api/me", json={"locale": "de"}, headers=headers)
    r = await auth_client.patch("/api/me", json={"theme": "light"}, headers=headers)
    assert r.status_code == 200
    assert r.json()["locale"] == "de"
    assert r.json()["theme"] == "light"
    assert r.json()["home_currency"] == "EUR"


async def test_patch_me_rejects_invalid_values_with_422(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    headers = await _csrf_headers(auth_client)
    bad_bodies = [
        {"home_currency": "XXL"},
        {"home_currency": "eur"},
        {"home_currency": "ZZZ"},
        {"home_currency": "EURO"},
        {"locale": "xx"},
        {"locale": "EN"},
        {"theme": "blue"},
        {"display_name": "x" * 101},
        {"display_name": None},
        {"unknown_field": "x"},
    ]
    for body in bad_bodies:
        r = await auth_client.patch("/api/me", json=body, headers=headers)
        assert r.status_code == 422, body
    user = await db_session.scalar(select(User))
    assert user is not None
    await db_session.refresh(user)
    assert (user.home_currency, user.locale, user.theme, user.display_name) == (
        "EUR",
        "en",
        "system",
        "",
    )


async def test_user_only_sees_and_changes_own_settings(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer, "a@example.com")
    await auth_client.patch(
        "/api/me",
        json={"display_name": "Alice", "theme": "dark"},
        headers=await _csrf_headers(auth_client),
    )
    auth_client.cookies.clear()

    await sign_in(auth_client, mailer, "b@example.com")
    r = await auth_client.get("/api/auth/me")
    assert r.json()["email"] == "b@example.com"
    assert r.json()["display_name"] == ""
    assert r.json()["theme"] == "system"

    await auth_client.patch(
        "/api/me", json={"display_name": "Bob"}, headers=await _csrf_headers(auth_client)
    )
    auth_client.cookies.clear()

    await sign_in(auth_client, mailer, "a@example.com")
    r = await auth_client.get("/api/auth/me")
    assert r.json()["display_name"] == "Alice"
    assert r.json()["theme"] == "dark"


async def test_auth_me_shares_settings_fields(auth_client: AsyncClient, mailer: FakeMailer) -> None:
    await sign_in(auth_client, mailer)
    await auth_client.patch(
        "/api/me", json={"display_name": "Paul"}, headers=await _csrf_headers(auth_client)
    )
    r = await auth_client.get("/api/auth/me")
    assert r.status_code == 200
    assert r.json()["display_name"] == "Paul"
    assert r.json()["home_currency"] == "EUR"


async def test_current_user_has_one_read_endpoint(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    # GET /api/auth/me is the only read; /api/me only accepts PATCH.
    await sign_in(auth_client, mailer)
    assert (await auth_client.get("/api/me")).status_code == 405


async def test_home_country_defaults_to_null_and_can_be_set_and_cleared(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    assert (await auth_client.get("/api/auth/me")).json()["home_country"] is None
    headers = await _csrf_headers(auth_client)
    r = await auth_client.patch("/api/me", json={"home_country": "PT"}, headers=headers)
    assert r.status_code == 200
    assert r.json()["home_country"] == "PT"
    assert (await auth_client.get("/api/auth/me")).json()["home_country"] == "PT"
    # Other settings leave it alone.
    r = await auth_client.patch("/api/me", json={"theme": "dark"}, headers=headers)
    assert r.json()["home_country"] == "PT"
    r = await auth_client.patch("/api/me", json={"home_country": None}, headers=headers)
    assert r.status_code == 200
    assert r.json()["home_country"] is None
    user = await db_session.scalar(select(User))
    assert user is not None
    await db_session.refresh(user)
    assert user.home_country is None


async def test_home_country_rejects_unknown_and_malformed_codes(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await sign_in(auth_client, mailer)
    headers = await _csrf_headers(auth_client)
    for value in ["XX", "ZZ", "de", "DEU", "", "D", 1]:
        r = await auth_client.patch("/api/me", json={"home_country": value}, headers=headers)
        assert r.status_code == 422, value
    user = await db_session.scalar(select(User))
    assert user is not None
    await db_session.refresh(user)
    assert user.home_country is None


async def test_home_country_patch_needs_csrf_and_is_private_to_the_user(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer, "a@example.com")
    r = await auth_client.patch("/api/me", json={"home_country": "DE"})
    assert r.status_code == 403
    await auth_client.patch(
        "/api/me", json={"home_country": "DE"}, headers=await _csrf_headers(auth_client)
    )
    auth_client.cookies.clear()
    await sign_in(auth_client, mailer, "b@example.com")
    assert (await auth_client.get("/api/auth/me")).json()["home_country"] is None


async def test_me_returns_locale_auto_true_for_new_user(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    r = await auth_client.get("/api/auth/me")
    assert r.json()["locale_auto"] is True


async def test_patch_me_accepts_es_and_fr_and_locale_alone_turns_auto_off(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    headers = await _csrf_headers(auth_client)
    for locale in ("es", "fr"):
        r = await auth_client.patch("/api/me", json={"locale": locale}, headers=headers)
        assert r.status_code == 200
        assert r.json()["locale"] == locale
        assert r.json()["locale_auto"] is False


async def test_patch_me_locale_with_locale_auto_true_keeps_auto_on(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    headers = await _csrf_headers(auth_client)
    await auth_client.patch("/api/me", json={"locale": "de"}, headers=headers)
    r = await auth_client.patch(
        "/api/me", json={"locale_auto": True, "locale": "fr"}, headers=headers
    )
    assert r.status_code == 200
    assert (r.json()["locale"], r.json()["locale_auto"]) == ("fr", True)
    r = await auth_client.patch("/api/me", json={"theme": "dark"}, headers=headers)
    assert r.json()["locale_auto"] is True


async def test_patch_me_locale_auto_alone_does_not_change_locale(
    auth_client: AsyncClient, mailer: FakeMailer
) -> None:
    await sign_in(auth_client, mailer)
    headers = await _csrf_headers(auth_client)
    await auth_client.patch("/api/me", json={"locale": "de"}, headers=headers)
    r = await auth_client.patch("/api/me", json={"locale_auto": True}, headers=headers)
    assert (r.json()["locale"], r.json()["locale_auto"]) == ("de", True)
