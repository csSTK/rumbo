import pytest
from fastapi import FastAPI
from httpx import AsyncClient
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings.deps import AiAccess
from rumbo.auth.models import User
from rumbo.config import Settings
from rumbo.main import create_app
from tests.assistant.conftest import _fresh_cipher
from tests.auth.conftest import FakeMailer, sign_in
from tests.trips.conftest import Actor, _client, mailer, settings

__all__ = ["Actor", "_fresh_cipher", "mailer", "make_actor", "settings"]


@pytest.fixture
async def make_actor(
    app: FastAPI, db_session: AsyncSession, settings: Settings, mailer: FakeMailer
):  # type: ignore[no-untyped-def]
    """Like the trips fixture, but draft runs need no AI key by default and the background
    runner only records its jobs in `actor.jobs` (pipeline tests run them on purpose)."""
    from rumbo.planner.draft import get_draft_runner
    from rumbo.planner.router import draft_ai

    clients: list[AsyncClient] = []

    made = 0

    async def factory(email: str) -> Actor:
        # First actor: the shared app; further actors: a fresh app. Tests pop `draft_ai` on one
        # actor's app to reach the real AI-key path, which must not touch the other actors.
        nonlocal made
        actor_app = app if made == 0 else create_app()
        made += 1
        client = _client(actor_app, db_session, settings)
        await client.__aenter__()
        clients.append(client)
        await sign_in(client, mailer, email)
        actor = Actor(client, email, actor_app, db_session)
        jobs: list = []

        async def record(job) -> None:  # type: ignore[no-untyped-def]
            jobs.append(job)

        actor_app.dependency_overrides[get_draft_runner] = lambda: record
        # The reservation row has a FK to users, so the access carries the signed-in user's id.
        user_id = (await db_session.scalars(select(User.id).where(User.email == email))).one()
        actor_app.dependency_overrides[draft_ai] = lambda: AiAccess(
            user_id=user_id,
            provider="anthropic",
            model="m",
            config=None,  # type: ignore[arg-type]
        )
        actor.jobs = jobs  # type: ignore[attr-defined]
        return actor

    yield factory
    for c in clients:
        await c.__aexit__(None, None, None)


@pytest.fixture(autouse=True)
def no_real_weather(monkeypatch: pytest.MonkeyPatch) -> None:
    """Planner tests never reach Open-Meteo; weather tests override `get_weather_source`."""
    from rumbo.integrations.weather import OpenMeteoClient, WeatherError

    async def offline(self, point, start, end):  # type: ignore[no-untyped-def]
        raise WeatherError("offline in tests")

    monkeypatch.setattr(OpenMeteoClient, "forecast", offline)
