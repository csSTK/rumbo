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

    command.upgrade(config, "0076")
    assert not NEW & set(_tables(url))

    command.upgrade(config, "0077")
    assert NEW <= set(_tables(url))

    command.downgrade(config, "0076")
    assert not NEW & set(_tables(url))

    command.upgrade(config, "head")
    assert NEW <= set(_tables(url))


LINKS = {"trip_calendar_links"}

# conname, contype and (for foreign keys) ON DELETE: a = no action, c = cascade.
LINK_CONSTRAINTS = (
    "ck_trip_calendar_links_error_code c -, "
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
    command.upgrade(config, "0077")
    assert not LINKS & set(_tables(url))

    command.upgrade(config, "0078")
    assert LINKS <= set(_tables(url))

    command.downgrade(config, "0077")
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


EVENT_MAP = {"calendar_event_map"}
EVENT_MAP_CONSTRAINTS = (
    "ck_calendar_event_map_note_code c -, "
    "ck_calendar_event_map_state c -, "
    "ck_calendar_event_map_subject_kind c -, "
    "fk_calendar_event_map_link_id_trip_calendar_links f c, "
    "pk_calendar_event_map p -, "
    "uq_calendar_event_map_link_id_rumbo_id u -"
)
EVENT_MAP_INDEXES = (
    "ix_calendar_event_map_link_id_state, pk_calendar_event_map, "
    "uq_calendar_event_map_link_id_rumbo_id"
)


def test_calendar_event_map_migration_upgrades_and_downgrades(database_url: str) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "0078")
    assert not EVENT_MAP & set(_tables(url))

    command.upgrade(config, "0079")
    assert EVENT_MAP <= set(_tables(url))

    command.downgrade(config, "0078")
    assert not EVENT_MAP & set(_tables(url))
    assert LINKS <= set(_tables(url))

    command.upgrade(config, "head")
    assert EVENT_MAP <= set(_tables(url))


def test_calendar_event_map_constraints_and_indexes_have_expected_names(
    database_url: str,
) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "head")

    constraints_sql = (
        "SELECT string_agg(conname || ' ' || contype::text || ' ' "
        "|| CASE WHEN contype = 'f' THEN confdeltype::text ELSE '-' END, ', ' ORDER BY conname) "
        "FROM pg_constraint WHERE conrelid = 'calendar_event_map'::regclass"
    )
    indexes_sql = (
        "SELECT string_agg(indexname, ', ' ORDER BY indexname) "
        "FROM pg_indexes WHERE tablename = 'calendar_event_map'"
    )
    assert asyncio.run(_run(url, constraints_sql)) == [EVENT_MAP_CONSTRAINTS]
    assert asyncio.run(_run(url, indexes_sql)) == [EVENT_MAP_INDEXES]


def test_trip_calendar_link_error_columns_migration_upgrades_and_downgrades(
    database_url: str,
) -> None:
    config, url = _config(database_url)
    cols_sql = (
        "SELECT count(*) FROM information_schema.columns "
        "WHERE table_name = 'trip_calendar_links' "
        "AND column_name IN ('error_code', 'failure_count', 'next_allowed_at')"
    )
    command.upgrade(config, "0083")
    assert asyncio.run(_run(url, cols_sql)) == ["0"]

    command.upgrade(config, "0084")
    assert asyncio.run(_run(url, cols_sql)) == ["3"]
    check_sql = (
        "SELECT conname FROM pg_constraint WHERE conname = 'ck_trip_calendar_links_error_code'"
    )
    assert asyncio.run(_run(url, check_sql)) == ["ck_trip_calendar_links_error_code"]

    command.downgrade(config, "0083")
    assert asyncio.run(_run(url, cols_sql)) == ["0"]
    assert asyncio.run(_run(url, check_sql)) == []

    command.upgrade(config, "head")
    assert asyncio.run(_run(url, cols_sql)) == ["3"]


def test_calendar_read_only_error_code_migration_upgrades_and_downgrades(
    database_url: str,
) -> None:
    config, url = _config(database_url)
    check_sql = (
        "SELECT pg_get_constraintdef(oid) FROM pg_constraint "
        "WHERE conname = 'ck_trip_calendar_links_error_code'"
    )
    command.upgrade(config, "0085")
    assert "calendar_read_only" not in asyncio.run(_run(url, check_sql))[0]
    command.upgrade(config, "0086")
    assert "calendar_read_only" in asyncio.run(_run(url, check_sql))[0]
    command.downgrade(config, "0085")
    assert "calendar_read_only" not in asyncio.run(_run(url, check_sql))[0]
    command.upgrade(config, "head")
