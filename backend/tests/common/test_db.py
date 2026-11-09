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
