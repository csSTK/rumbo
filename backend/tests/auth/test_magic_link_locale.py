from httpx import AsyncClient
from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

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
