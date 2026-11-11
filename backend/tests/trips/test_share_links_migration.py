import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.auth.test_migration import _run, _tables
from tests.trips.test_migration import BACKEND_DIR

# conname, contype and (for foreign keys) ON DELETE: a = no action, c = cascade, n = set null.
SHARE_LINK_CONSTRAINTS = (
    "fk_trip_share_links_created_by_user_id_users f n, "
    "fk_trip_share_links_trip_id_trips f c, "
    "pk_trip_share_links p -, "
    "uq_trip_share_links_token_hash u -"
)
SHARE_LINK_INDEXES = (
    "ix_trip_share_links_trip_id, pk_trip_share_links, "
    "uq_trip_share_links_one_active, uq_trip_share_links_token_hash"
)


def test_trip_share_links_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert "trip_share_links" in _tables(url)

    command.downgrade(config, "0010")
    assert "trip_share_links" not in _tables(url)
    assert "documents" in _tables(url)

    command.upgrade(config, "head")
    assert "trip_share_links" in _tables(url)


def test_trip_share_links_constraints_and_indexes_have_expected_names(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, "head")

    constraints_sql = (
        "SELECT string_agg(conname || ' ' || contype::text || ' ' "
        "|| CASE WHEN contype = 'f' THEN confdeltype::text ELSE '-' END, ', ' ORDER BY conname) "
        "FROM pg_constraint WHERE conrelid = 'trip_share_links'::regclass"
    )
    indexes_sql = (
        "SELECT string_agg(indexname, ', ' ORDER BY indexname) "
        "FROM pg_indexes WHERE tablename = 'trip_share_links'"
    )
    assert asyncio.run(_run(url, constraints_sql)) == [SHARE_LINK_CONSTRAINTS]
    assert asyncio.run(_run(url, indexes_sql)) == [SHARE_LINK_INDEXES]
