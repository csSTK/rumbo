import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables

# conname, contype and (for foreign keys) ON DELETE: a = no action, c = cascade, n = set null.
CONSTRAINTS = (
    "fk_calendar_feeds_trip_id_trips f c, "
    "fk_calendar_feeds_user_id_users f c, "
    "pk_calendar_feeds p -, "
    "uq_calendar_feeds_token_hash u -"
)
INDEXES = (
    "ix_calendar_feeds_trip_id, pk_calendar_feeds, "
    "uq_calendar_feeds_one_active, uq_calendar_feeds_token_hash"
)


def _config(database_url: str) -> tuple[Config, str]:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config, url


def test_calendar_feeds_migration_upgrades_and_downgrades(database_url: str) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "head")
    assert "calendar_feeds" in _tables(url)

    command.downgrade(config, "0049")
    assert "calendar_feeds" not in _tables(url)
    assert "trip_share_links" in _tables(url)

    command.upgrade(config, "head")
    assert "calendar_feeds" in _tables(url)


def test_calendar_feeds_constraints_and_indexes_have_expected_names(database_url: str) -> None:
    config, url = _config(database_url)
    command.upgrade(config, "head")

    constraints_sql = (
        "SELECT string_agg(conname || ' ' || contype::text || ' ' "
        "|| CASE WHEN contype = 'f' THEN confdeltype::text ELSE '-' END, ', ' ORDER BY conname) "
        "FROM pg_constraint WHERE conrelid = 'calendar_feeds'::regclass"
    )
    indexes_sql = (
        "SELECT string_agg(indexname, ', ' ORDER BY indexname) "
        "FROM pg_indexes WHERE tablename = 'calendar_feeds'"
    )
    partial_sql = "SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_calendar_feeds_one_active'"
    assert asyncio.run(_run(url, constraints_sql)) == [CONSTRAINTS]
    assert asyncio.run(_run(url, indexes_sql)) == [INDEXES]
    definition = asyncio.run(_run(url, partial_sql))[0]
    assert "UNIQUE" in definition
    assert "(trip_id, user_id)" in definition
    assert "revoked_at IS NULL" in definition
