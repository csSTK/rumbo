import pytest
from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth import service
from rumbo.auth.models import User
from rumbo.auth.service import get_or_create_user
from tests.auth.conftest import FakeMailer


async def test_new_user_gets_english_mail(auth_client: AsyncClient, mailer: FakeMailer) -> None:
    r = await auth_client.post("/api/auth/link", json={"email": "new@example.com"})
    assert r.status_code == 202
    assert mailer.sent[-1]["subject"] == "Sign in to Rumbo"
    assert "Use this link to sign in to Rumbo:" in mailer.sent[-1]["text"]


async def test_known_user_with_german_locale_gets_german_mail(
    auth_client: AsyncClient, mailer: FakeMailer, db_session: AsyncSession
) -> None:
    await get_or_create_user(db_session, "de@example.com")
    await db_session.execute(update(User).where(User.email == "de@example.com").values(locale="de"))
    await db_session.commit()

    r = await auth_client.post("/api/auth/link", json={"email": "de@example.com"})
    assert r.status_code == 202
    assert mailer.sent[-1]["subject"] == "Anmelden bei Rumbo"
    assert "Mit diesem Link meldest du dich bei Rumbo an:" in mailer.sent[-1]["text"]
    assert "Anmelden</a>" in mailer.sent[-1]["html"]


async def test_unknown_address_with_locale_renders_mail_in_that_language(
    auth_client: AsyncClient, mailer: FakeMailer, monkeypatch: pytest.MonkeyPatch
) -> None:
    languages: list[str] = []
    real = service.render_magic_link

    def spy(url: str, language: str = "en"):  # type: ignore[no-untyped-def]
        languages.append(language)
        return real(url, language)

    monkeypatch.setattr(service, "render_magic_link", spy)
    r = await auth_client.post("/api/auth/link", json={"email": "fr@example.com", "locale": "fr"})
    assert r.status_code == 202
    assert languages == ["fr"]


async def test_known_de_user_ignores_locale_in_request(
    auth_client: AsyncClient,
    mailer: FakeMailer,
    db_session: AsyncSession,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    await get_or_create_user(db_session, "de2@example.com")
    await db_session.execute(
        update(User).where(User.email == "de2@example.com").values(locale="de")
    )
    await db_session.commit()
    languages: list[str] = []
    real = service.render_magic_link

    def spy(url: str, language: str = "en"):  # type: ignore[no-untyped-def]
        languages.append(language)
        return real(url, language)

    monkeypatch.setattr(service, "render_magic_link", spy)
    r = await auth_client.post("/api/auth/link", json={"email": "de2@example.com", "locale": "fr"})
    assert r.status_code == 202
    assert languages == ["de"]


async def test_link_request_rejects_unknown_locale(auth_client: AsyncClient) -> None:
    r = await auth_client.post("/api/auth/link", json={"email": "x@example.com", "locale": "xx"})
    assert r.status_code == 422
