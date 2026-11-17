import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, TRIP_TABLES, _run, _tables


def _config(url: str) -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def test_private_notes_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = _config(url)

    command.upgrade(config, "head")
    assert "private_notes" in _tables(url)

    command.downgrade(config, "0032")
    assert "private_notes" not in _tables(url)
    assert TRIP_TABLES <= _tables(url)

    command.upgrade(config, "head")
    assert "private_notes" in _tables(url)
