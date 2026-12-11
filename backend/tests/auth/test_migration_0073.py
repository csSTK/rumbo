# ruff: noqa: S608
import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run

COLUMN_SQL = (
    "SELECT concat_ws('|', data_type, character_maximum_length, is_nullable, column_default) "
    "FROM information_schema.columns "
    "WHERE table_schema = 'public' AND table_name = 'users' AND column_name = 'home_country'"
)


def _setup(database_url: str) -> tuple[Config, str]:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config, url


def _insert_user(url: str, email: str, home_country: str | None = None) -> None:
    cols = "id, email, inbox_token" + (", home_country" if home_country else "")
    vals = f"'{uuid.uuid4()}', '{email}', '{uuid.uuid4().hex}'"
    if home_country:
        vals += f", '{home_country}'"
    asyncio.run(_run(url, f"INSERT INTO users ({cols}) VALUES ({vals})"))


def test_home_country_migration_adds_nullable_column_and_round_trips(database_url: str) -> None:
    config, url = _setup(database_url)

    command.upgrade(config, "0072")
    assert not asyncio.run(_run(url, COLUMN_SQL))
    _insert_user(url, "old@example.com")

    command.upgrade(config, "head")
    assert asyncio.run(_run(url, COLUMN_SQL)) == ["character|2|YES"]
    rows = asyncio.run(
        _run(url, "SELECT home_country IS NULL FROM users WHERE email = 'old@example.com'")
    )
    assert rows == ["True"]

    command.downgrade(config, "0072")
    assert not asyncio.run(_run(url, COLUMN_SQL))
    command.upgrade(config, "head")
    assert asyncio.run(_run(url, COLUMN_SQL)) == ["character|2|YES"]


@pytest.mark.parametrize("bad", ["de", "DEU", "D1", "D"])
def test_home_country_check_rejects_non_uppercase_codes(database_url: str, bad: str) -> None:
    config, url = _setup(database_url)
    command.upgrade(config, "head")

    _insert_user(url, "ok@example.com", "DE")
    with pytest.raises(Exception, match="home_country"):
        _insert_user(url, "bad@example.com", bad)
