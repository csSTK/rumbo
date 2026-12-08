import asyncio
import os
import uuid
from collections.abc import AsyncIterator, Iterator
from pathlib import Path

import asyncpg
import pytest
from alembic import command
from alembic.config import Config
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from testcontainers.community.postgres import PostgresContainer

from rumbo.common.db import get_session
from rumbo.config import Settings
from rumbo.holidays.service import _failed_at
from rumbo.integrations.fx import EcbClient, FxFetchError
from rumbo.integrations.holidays import HolidayError, NagerHolidaySource
from rumbo.integrations.weather import OpenMeteoClient, WeatherError
from rumbo.main import create_app
from rumbo.sync.tables import new_place_quota
from tests.helpers.llm import DraftClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
# Same image family as docker-compose.dev.yml. The bare `postgis/postgis:16` tag does not exist,
# so pin a real one. It is amd64-only; on arm64 hosts set RUMBO_TEST_POSTGIS_IMAGE, e.g.
# imresamu/postgis:16-3.5-bookworm (multi-arch build of the same image).
POSTGIS_IMAGE = os.environ.get("RUMBO_TEST_POSTGIS_IMAGE", "postgis/postgis:16-3.5")
# An already running PostGIS server (postgresql://user[:password]@host:port/db) instead of a
# container, for places without Docker. The Taskpod sandbox provides one as TASKPOD_POSTGRES_URL.
POSTGRES_SERVER_URL = os.environ.get("RUMBO_TEST_POSTGRES_URL") or os.environ.get(
    "TASKPOD_POSTGRES_URL"
)


def _migrate(url: str) -> None:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, "head")


async def _admin(server_url: str, sql: str) -> None:
    connection = await asyncpg.connect(server_url)
    try:
        await connection.execute(sql)
    finally:
        await connection.close()


@pytest.fixture(scope="session")
def database_url() -> Iterator[str]:
    """One fresh PostGIS database per test session, schema built by `alembic upgrade head`."""
    if POSTGRES_SERVER_URL:
        # A new database on the given server, so parallel or repeated sessions never share one.
        name = f"rumbo_test_{uuid.uuid4().hex[:12]}"
        server = POSTGRES_SERVER_URL.rsplit("/", 1)[0]
        asyncio.run(_admin(POSTGRES_SERVER_URL, f'CREATE DATABASE "{name}"'))
        try:
            url = f"{server.replace('postgresql://', 'postgresql+asyncpg://', 1)}/{name}"
            _migrate(url)
            yield url
        finally:
            drop = f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)'
            asyncio.run(_admin(POSTGRES_SERVER_URL, drop))
        return
    with PostgresContainer(POSTGIS_IMAGE, driver="asyncpg") as postgres:
        url = postgres.get_connection_url()
        _migrate(url)
        yield url


@pytest.fixture
async def db_session(database_url: str) -> AsyncIterator[AsyncSession]:
    """Session whose work is rolled back at the end of each test.

    Everything is ONE transaction, so every `updated_at = now()` an API call writes is the test's
    start time, while a sync pull cursor is the later live clock (`clock_timestamp()`). Never pass
    `since=<cursor of an earlier pull>` and expect rows written through the API after it: on a slow
    host (setup > the 2 s pull overlap) they are missed. Use `tests.helpers.sync.txn_since` (the
    transaction's `now()`), or give the row an explicit later `updated_at`."""
    engine = create_async_engine(database_url, poolclass=NullPool)
    async with engine.connect() as connection:
        transaction = await connection.begin()
        session = AsyncSession(
            bind=connection, expire_on_commit=False, join_transaction_mode="create_savepoint"
        )
        try:
            yield session
        finally:
            await session.close()
            await transaction.rollback()
    await engine.dispose()


def reset_shared_app(app: FastAPI) -> None:
    """Drop dependency overrides and all per-app state, then give the app a fresh place quota."""
    app.dependency_overrides.clear()
    app.state._state.clear()
    app.state.place_quota = new_place_quota()


@pytest.fixture(scope="session")
def shared_app() -> FastAPI:
    """One app per session (per xdist worker): create_app() plus route setup cost ~0.13 s a test."""
    return create_app()


@pytest.fixture
def app(shared_app: FastAPI) -> Iterator[FastAPI]:
    """The shared app with a clean slate per test: no dependency overrides and no per-app state
    (place quota, lazily created rate limiters and caches) from an earlier test. Tests that need a
    different app (lifespan, settings at create time) call create_app() themselves."""

    reset_shared_app(shared_app)
    yield shared_app
    reset_shared_app(shared_app)


@pytest.fixture
async def client(app: FastAPI, db_session: AsyncSession) -> AsyncIterator[AsyncClient]:

    async def override_session() -> AsyncIterator[AsyncSession]:
        yield db_session

    app.dependency_overrides[get_session] = override_session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        yield c


@pytest.fixture
def llm(monkeypatch: pytest.MonkeyPatch) -> DraftClient:
    """Scripted fake LLM client (no network) for planner, bookings and pois tests."""
    client = DraftClient()
    monkeypatch.setattr("rumbo.ai_settings.factory.build_client", lambda provider, **kw: client)
    return client


# The env files Settings reads in production; the autouse fixture below blanks them per test.
SETTINGS_ENV_FILES = Settings.model_config["env_file"]


@pytest.fixture(autouse=True)
def no_dotenv_in_settings(monkeypatch: pytest.MonkeyPatch) -> None:
    """A developer's root .env never leaks into Settings() in tests.

    Tests that need a value set the environment or pass it explicitly; one that checks the
    env-file loading itself passes `_env_file=...` (which overrides this).
    """
    monkeypatch.setitem(Settings.model_config, "env_file", ())


@pytest.fixture(autouse=True)
def no_real_weather(monkeypatch: pytest.MonkeyPatch) -> None:
    """No test reaches Open-Meteo: a client without an injected transport (the production
    default) answers with WeatherError. Tests that need weather inject a transport or override
    `get_weather_source`."""
    original = OpenMeteoClient.forecast

    async def guarded(self, point, start, end):  # type: ignore[no-untyped-def]
        if self._transport is None:
            raise WeatherError("offline in tests")
        return await original(self, point, start, end)

    monkeypatch.setattr(OpenMeteoClient, "forecast", guarded)


@pytest.fixture(autouse=True)
def no_real_holidays(monkeypatch: pytest.MonkeyPatch) -> None:
    """No test reaches Nager.Date: a source without an injected transport (the production
    default) answers with HolidayError. Tests that need holidays inject a transport or override
    `get_holiday_source`."""
    original = NagerHolidaySource.fetch

    async def guarded(self, country, year):  # type: ignore[no-untyped-def]
        if self._transport is None:
            raise HolidayError("offline in tests")
        return await original(self, country, year)

    monkeypatch.setattr(NagerHolidaySource, "fetch", guarded)


@pytest.fixture(autouse=True)
def no_real_emission_zones(monkeypatch: pytest.MonkeyPatch) -> None:
    """No test reaches Overpass for low-emission zones: `legs.compute` gets no default zone
    check (snapshot stays NULL). Tests that need one pass `zones=` or swap `_zone_check_factory`."""
    monkeypatch.setattr("rumbo.trips.legs._zone_check_factory", lambda: None)


@pytest.fixture(autouse=True)
def clear_holiday_backoff() -> Iterator[None]:
    """The holiday failure backoff is process-wide state; no test inherits or leaves one."""
    _failed_at.clear()
    yield
    _failed_at.clear()


@pytest.fixture(autouse=True)
def no_real_fx(monkeypatch: pytest.MonkeyPatch) -> None:
    """No test reaches the ECB: a client without an injected transport (the production default)
    answers with FxFetchError, as an unreachable ECB does. Sync handlers call `get_rate_source()`
    directly, so this guard, not a dependency override, keeps them offline. Tests that need rates
    inject a transport or a fake rate source."""
    original_daily = EcbClient.fetch_daily
    original_history = EcbClient.fetch_history

    async def guarded_daily(self):  # type: ignore[no-untyped-def]
        if self._transport is None:
            raise FxFetchError("offline in tests")
        return await original_daily(self)

    async def guarded_history(self):  # type: ignore[no-untyped-def]
        if self._transport is None:
            raise FxFetchError("offline in tests")
        return await original_history(self)

    monkeypatch.setattr(EcbClient, "fetch_daily", guarded_daily)
    monkeypatch.setattr(EcbClient, "fetch_history", guarded_history)
