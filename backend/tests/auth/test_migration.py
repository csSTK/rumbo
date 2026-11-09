import asyncio
import uuid
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy import text
from sqlalchemy.engine import make_url
from sqlalchemy.ext.asyncio import create_async_engine
from sqlalchemy.pool import NullPool

BACKEND_DIR = Path(__file__).resolve().parents[2]
AUTH_TABLES = {"users", "magic_link_tokens", "sessions"}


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


def test_auth_migration_upgrades_and_downgrades(database_url: str) -> None:
    # Throwaway database in the test container so the shared schema stays untouched.
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert AUTH_TABLES <= _tables(url)

    command.downgrade(config, "base")
    assert not (AUTH_TABLES & _tables(url))

    command.upgrade(config, "head")
    assert AUTH_TABLES <= _tables(url)
