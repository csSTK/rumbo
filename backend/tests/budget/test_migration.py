import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.auth.test_migration import _run, _tables
from tests.trips.test_migration import BACKEND_DIR, TRIP_TABLES

BUDGET_TABLES = {"expenses", "expense_shares", "settlements", "fx_rates", "fx_fetches"}


def test_budget_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert BUDGET_TABLES <= _tables(url)

    command.downgrade(config, "0005")  # also drops the fx cache (0007)
    assert not (BUDGET_TABLES & _tables(url))
    assert TRIP_TABLES <= _tables(url)

    command.upgrade(config, "head")
    assert BUDGET_TABLES <= _tables(url)
