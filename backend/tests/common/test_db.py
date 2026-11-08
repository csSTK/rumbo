import uuid

from sqlalchemy import String, text
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, IdTimestampMixin


class Widget(IdTimestampMixin, Base):
    __tablename__ = "test_widget_models"
    name: Mapped[str] = mapped_column(String(20))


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


async def test_state_is_rolled_back_between_tests_first(db_session: AsyncSession) -> None:
    await db_session.execute(text("CREATE TABLE rollback_probe (id int)"))
    await db_session.execute(text("INSERT INTO rollback_probe VALUES (1)"))
    count = (await db_session.execute(text("SELECT count(*) FROM rollback_probe"))).scalar_one()
    assert count == 1


async def test_state_is_rolled_back_between_tests_second(db_session: AsyncSession) -> None:
    exists = (
        await db_session.execute(text("SELECT to_regclass('public.rollback_probe')"))
    ).scalar_one()
    assert exists is None
