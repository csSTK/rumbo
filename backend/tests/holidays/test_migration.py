import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, TRIP_TABLES, _run, _tables

HOLIDAY_TABLES = {"holiday_fetches", "public_holidays"}


def _config(url: str) -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def _rows(url: str, sql: str) -> set[str]:
    return set(asyncio.run(_run(url, sql)))


def _scratch_url(database_url: str) -> str:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    return make_url(database_url).set(database=name).render_as_string(hide_password=False)


def test_holidays_migration_upgrades_and_downgrades(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    command.upgrade(config, "0057")
    assert not (HOLIDAY_TABLES & _tables(url))

    command.upgrade(config, "head")
    assert HOLIDAY_TABLES <= _tables(url)

    command.downgrade(config, "0057")
    assert not (HOLIDAY_TABLES & _tables(url))
    assert TRIP_TABLES <= _tables(url)

    command.upgrade(config, "head")
    assert HOLIDAY_TABLES <= _tables(url)


def test_holidays_migration_creates_unique_and_lookup_indexes(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    fetch_index = _rows(
        url,
        "SELECT indexdef FROM pg_indexes WHERE tablename = 'holiday_fetches' "
        "AND indexname = 'uq_holiday_fetches_country_year'",
    )
    assert len(fetch_index) == 1
    assert "UNIQUE" in next(iter(fetch_index)) and "country" in next(iter(fetch_index))

    holiday_index = _rows(
        url,
        "SELECT indexdef FROM pg_indexes WHERE tablename = 'public_holidays' "
        "AND indexname = 'ix_public_holidays_country_date'",
    )
    assert len(holiday_index) == 1
    assert "country" in next(iter(holiday_index)) and "date" in next(iter(holiday_index))
