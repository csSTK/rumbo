from unittest.mock import AsyncMock, patch

import pytest
from sqlalchemy.ext.asyncio import AsyncEngine

from rumbo.common.db import get_engine, get_sessionmaker
from rumbo.config import get_settings
from rumbo.main import create_app


async def test_engine_disposed_when_lifespan_ends(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RUMBO_SECRET_KEY", "s" * 32)
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://u:p@localhost/x")
    get_settings.cache_clear()
    get_engine.cache_clear()
    get_sessionmaker.cache_clear()
    engine = get_engine()
    app = create_app()
    with patch.object(AsyncEngine, "dispose", new_callable=AsyncMock) as dispose:
        async with app.router.lifespan_context(app):
            dispose.assert_not_called()
        dispose.assert_awaited_once()
    assert get_engine() is not engine
    get_engine.cache_clear()
    get_sessionmaker.cache_clear()
    get_settings.cache_clear()


async def test_lifespan_without_engine_does_not_create_one() -> None:
    get_engine.cache_clear()
    get_sessionmaker.cache_clear()
    app = create_app()
    async with app.router.lifespan_context(app):
        pass
    assert get_engine.cache_info().currsize == 0
