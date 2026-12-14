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


LINKS = {"trip_calendar_links"}

# conname, contype and (for foreign keys) ON DELETE: a = no action, c = cascade.
LINK_CONSTRAINTS = (
    "ck_trip_calendar_links_status c -, "
    "fk_trip_calendar_links_account_id_calendar_accounts f c, "
    "fk_trip_calendar_links_trip_id_trips f c, "
    "fk_trip_calendar_links_user_id_users f c, "
    "pk_trip_calendar_links p -, "
    "uq_trip_calendar_links_trip_id_user_id u -"
)
LINK_INDEXES = (
    "ix_trip_calendar_links_account_id, ix_trip_calendar_links_user_id, "
    "pk_trip_calendar_links, uq_trip_calendar_links_trip_id_user_id"
)


def _config(database_url: str) -> tuple[Config, str]:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config, url


def test_trip_calendar_links_migration_upgrades_and_downgrades(database_url: str) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "0075")
    assert not LINKS & set(_tables(url))

    command.upgrade(config, "0076")
    assert LINKS <= set(_tables(url))

    command.downgrade(config, "0075")
    assert not LINKS & set(_tables(url))
    assert NEW <= set(_tables(url))

    command.upgrade(config, "head")
    assert LINKS <= set(_tables(url))


def test_trip_calendar_links_constraints_and_indexes_have_expected_names(
    database_url: str,
) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "head")

    constraints_sql = (
        "SELECT string_agg(conname || ' ' || contype::text || ' ' "
        "|| CASE WHEN contype = 'f' THEN confdeltype::text ELSE '-' END, ', ' ORDER BY conname) "
        "FROM pg_constraint WHERE conrelid = 'trip_calendar_links'::regclass"
    )
    indexes_sql = (
        "SELECT string_agg(indexname, ', ' ORDER BY indexname) "
        "FROM pg_indexes WHERE tablename = 'trip_calendar_links'"
    )
    assert asyncio.run(_run(url, constraints_sql)) == [LINK_CONSTRAINTS]
    assert asyncio.run(_run(url, indexes_sql)) == [LINK_INDEXES]
