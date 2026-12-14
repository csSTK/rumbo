# ruff: noqa: S608
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables

NEW = {"calendar_accounts", "calendar_oauth_states"}


def test_calendar_sync_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0074")
    assert not NEW & set(_tables(url))

    command.upgrade(config, "0075")
    assert NEW <= set(_tables(url))

    command.downgrade(config, "0074")
    assert not NEW & set(_tables(url))

    command.upgrade(config, "head")
    assert NEW <= set(_tables(url))
