import os
from collections.abc import AsyncIterator, Iterator
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool
from testcontainers.community.postgres import PostgresContainer

from rumbo.common.db import get_session
from rumbo.main import create_app
from tests.helpers.llm import DraftClient

BACKEND_DIR = Path(__file__).resolve().parents[1]
# Same image family as docker-compose.dev.yml. The bare `postgis/postgis:16` tag does not exist,
# so pin a real one. It is amd64-only; on arm64 hosts set RUMBO_TEST_POSTGIS_IMAGE, e.g.
# imresamu/postgis:16-3.5-bookworm (multi-arch build of the same image).
POSTGIS_IMAGE = os.environ.get("RUMBO_TEST_POSTGIS_IMAGE", "postgis/postgis:16-3.5")


@pytest.fixture(scope="session")
def database_url() -> Iterator[str]:
    """One PostGIS container per test session, schema built by `alembic upgrade head`."""
    with PostgresContainer(POSTGIS_IMAGE, driver="asyncpg") as postgres:
        url = postgres.get_connection_url()
        config = Config(str(BACKEND_DIR / "alembic.ini"))
        config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
        config.set_main_option("sqlalchemy.url", url)
        command.upgrade(config, "head")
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


@pytest.fixture
async def client(db_session: AsyncSession) -> AsyncIterator[AsyncClient]:
    app = create_app()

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
