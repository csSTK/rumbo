from collections.abc import AsyncIterator

import pytest
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.main import create_app


async def test_health_reports_database_ok(client: AsyncClient) -> None:
    response = await client.get("/api/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok", "database": "ok"}


async def test_health_is_degraded_503_when_database_unreachable() -> None:
    app = create_app()
    engine = create_async_engine(
        "postgresql+asyncpg://nobody:nobody@127.0.0.1:1/none", poolclass=NullPool
    )

    async def broken_session() -> AsyncIterator[AsyncSession]:
        async with AsyncSession(engine) as session:
            yield session

    app.dependency_overrides[get_session] = broken_session
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
        response = await c.get("/api/health")
    assert response.status_code == 503
    assert response.json() == {"status": "degraded", "database": "unavailable"}


async def test_health_works_without_secret_key(
    db_session: AsyncSession, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("RUMBO_SECRET_KEY", raising=False)
    monkeypatch.setitem(Settings.model_config, "env_file", ())
    get_settings.cache_clear()
    try:
        app = create_app()

        async def override_session() -> AsyncIterator[AsyncSession]:
            yield db_session

        app.dependency_overrides[get_session] = override_session
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as c:
            response = await c.get("/api/health")
        assert response.status_code == 200
    finally:
        get_settings.cache_clear()
