import uuid

from sqlalchemy import MetaData, String, text
from sqlalchemy.ext.asyncio import AsyncConnection, AsyncSession, create_async_engine
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column
from sqlalchemy.pool import NullPool

from rumbo.common.db import IdTimestampMixin


class _TestBase(DeclarativeBase):
    # Own metadata: test-only models must never reach rumbo.common.db.Base.metadata,
    # which migrations and schema-drift checks read.
    metadata = MetaData()


class Widget(IdTimestampMixin, _TestBase):
    __tablename__ = "test_widget_models"
    name: Mapped[str] = mapped_column(String(20))


async def _probe_exists(executor: AsyncSession | AsyncConnection) -> bool:
    regclass = (
        await executor.execute(text("SELECT to_regclass('public.rollback_probe')"))
    ).scalar_one()
    return regclass is not None


async def test_postgis_is_available(db_session: AsyncSession) -> None:
    version = (await db_session.execute(text("SELECT postgis_version()"))).scalar_one()
    assert version


async def test_alembic_head_enabled_postgis_extension(db_session: AsyncSession) -> None:
    result = await db_session.execute(text("SELECT 1 FROM pg_extension WHERE extname = 'postgis'"))
    assert result.scalar_one() == 1


async def test_mixin_provides_uuid_pk_and_timestamps(db_session: AsyncSession) -> None:
    conn = await db_session.connection()
    await conn.run_sync(lambda c: Widget.__table__.create(c))  # type: ignore[attr-defined]
    widget = Widget(name="a")
    db_session.add(widget)
    await db_session.flush()
    await db_session.refresh(widget)
    assert isinstance(widget.id, uuid.UUID)
    assert widget.created_at is not None
    assert widget.updated_at is not None


async def test_rollback_isolation(db_session: AsyncSession, database_url: str) -> None:
    # Self-contained: the probe table is created here and only here, so the test does not
    # depend on another test running first. The initial check fails if any earlier test
    # left the table behind (a leak).
    assert await _probe_exists(db_session) is False

    await db_session.execute(text("CREATE TABLE rollback_probe (id int)"))
    await db_session.execute(text("INSERT INTO rollback_probe VALUES (1)"))
    count = (await db_session.execute(text("SELECT count(*) FROM rollback_probe"))).scalar_one()
    assert count == 1

    # The writes live only in the fixture's open transaction: an independent connection
    # must not see them. A committed write would show up here.
    engine = create_async_engine(database_url, poolclass=NullPool)
    try:
        async with engine.connect() as other:
            assert await _probe_exists(other) is False
    finally:
        await engine.dispose()


def test_engine_gets_ssl_connect_args(monkeypatch) -> None:  # type: ignore[no-untyped-def]
    from unittest.mock import patch

    from rumbo.common import db
    from rumbo.config import get_settings

    monkeypatch.setenv("RUMBO_SECRET_KEY", "k")
    monkeypatch.setenv("DB_SSLMODE", "require")
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://u:p@h/x")
    get_settings.cache_clear()
    db.get_engine.cache_clear()
    try:
        with patch.object(db, "create_async_engine") as create:
            db.get_engine()
        assert create.call_args.kwargs["connect_args"] == {"ssl": "require"}
    finally:
        get_settings.cache_clear()
        db.get_engine.cache_clear()


def test_engine_refuses_to_start_without_database_config(monkeypatch) -> None:  # type: ignore[no-untyped-def]
    import pytest

    from rumbo.common import db
    from rumbo.config import Settings

    for var in ("DATABASE_URL", "DB_PASSWORD"):
        monkeypatch.delenv(var, raising=False)
    monkeypatch.setattr(db, "get_settings", lambda: Settings(_env_file=None))  # type: ignore[call-arg]
    db.get_engine.cache_clear()
    try:
        with pytest.raises(RuntimeError, match="DATABASE_URL or DB_PASSWORD"):
            db.get_engine()
    finally:
        db.get_engine.cache_clear()


def test_alembic_env_uses_the_same_ssl_connect_args(monkeypatch, tmp_path) -> None:  # type: ignore[no-untyped-def]
    """migrations/env.py must pass DB_SSLMODE like the app engine (TLS parity)."""
    from pathlib import Path
    from unittest.mock import patch

    import pytest
    from alembic import command
    from alembic.config import Config

    from rumbo.config import get_settings

    backend = Path(__file__).resolve().parents[2]
    monkeypatch.setenv("RUMBO_SECRET_KEY", "k")
    monkeypatch.setenv("DATABASE_URL", "postgresql+asyncpg://u:p@127.0.0.1:1/x")
    monkeypatch.setenv("DB_SSLMODE", "verify-full")
    get_settings.cache_clear()
    cfg = Config(str(backend / "alembic.ini"))
    cfg.set_main_option("script_location", str(backend / "migrations"))
    try:
        with patch(
            "sqlalchemy.ext.asyncio.create_async_engine", side_effect=RuntimeError("captured")
        ) as create:
            with pytest.raises(RuntimeError, match="captured"):
                command.upgrade(cfg, "head")
        assert create.call_args.kwargs["connect_args"] == {"ssl": "verify-full"}
    finally:
        get_settings.cache_clear()
