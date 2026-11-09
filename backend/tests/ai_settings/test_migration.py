import asyncio
import uuid
from pathlib import Path

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.auth.test_migration import _run, _tables

BACKEND_DIR = Path(__file__).resolve().parents[2]
AI_TABLES = {"user_ai_settings", "user_ai_provider_configs", "ai_usage"}


def test_ai_settings_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert AI_TABLES <= _tables(url)

    command.downgrade(config, "0003")
    assert not (AI_TABLES & _tables(url))
    assert "trips" in _tables(url)

    command.upgrade(config, "head")
    assert AI_TABLES <= _tables(url)
