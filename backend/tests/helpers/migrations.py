"""Alembic and raw-SQL helpers for migration tests."""

import asyncio
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

BACKEND_DIR = Path(__file__).resolve().parents[2]
TRIP_TABLES = {"trips", "trip_members", "days", "stops", "places"}


async def _run(url: str, sql: str) -> list[str]:
    engine = create_async_engine(url, poolclass=NullPool, isolation_level="AUTOCOMMIT")
    async with engine.connect() as conn:
        result = await conn.execute(text(sql))
        rows = [str(r[0]) for r in result] if result.returns_rows else []
    await engine.dispose()
    return rows


def _tables(url: str) -> set[str]:
    sql = "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'"
    return set(asyncio.run(_run(url, sql)))
