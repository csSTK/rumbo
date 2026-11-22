import uuid
from collections.abc import AsyncIterator
from datetime import datetime
from functools import lru_cache
from typing import Any

from sqlalchemy import DateTime, MetaData, event, func
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.orm import DeclarativeBase, Mapped, Mapper, mapped_column

from rumbo.config import get_settings

NAMING_CONVENTION = {
    "ix": "ix_%(column_0_label)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}


class Base(DeclarativeBase):
    metadata = MetaData(naming_convention=NAMING_CONVENTION)


class IdTimestampMixin:
    """UUID primary key plus created_at / updated_at (server-side defaults)."""

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )


class SyncMixin(IdTimestampMixin):
    """Offline-sync columns: `version` (bumped on every update) and `deleted_at` (soft delete)."""

    version: Mapped[int] = mapped_column(default=1, server_default="1")
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)


@event.listens_for(SyncMixin, "before_update", propagate=True)
def _bump_version(mapper: Mapper[Any], connection: Connection, target: SyncMixin) -> None:
    target.version = (target.version or 0) + 1


@lru_cache
def get_engine() -> AsyncEngine:
    settings = get_settings()
    return create_async_engine(
        settings.require_database_url(), pool_pre_ping=True, connect_args=settings.db_connect_args
    )


async def dispose_engine() -> None:
    """Close the cached engine's pool (app shutdown) and reset the engine/sessionmaker caches."""
    if get_engine.cache_info().currsize:
        await get_engine().dispose()
    get_sessionmaker.cache_clear()
    get_engine.cache_clear()


@lru_cache
def get_sessionmaker() -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(get_engine(), expire_on_commit=False)


async def get_session() -> AsyncIterator[AsyncSession]:
    """FastAPI dependency: one session per request."""
    async with get_sessionmaker()() as session:
        yield session
