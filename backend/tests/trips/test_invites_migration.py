import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.auth.test_migration import _run, _tables
from tests.trips.test_migration import BACKEND_DIR


def test_trip_invites_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert "trip_invites" in _tables(url)
    indexes = asyncio.run(
        _run(
            url,
            "SELECT string_agg(indexname, ', ' ORDER BY indexname) "
            "FROM pg_indexes WHERE tablename = 'trip_invites'",
        )
    )
    assert "uq_trip_invites_pending" in indexes[0]

    command.downgrade(config, "0019")
    assert "trip_invites" not in _tables(url)
    assert "trip_members" in _tables(url)

    command.upgrade(config, "head")
    assert "trip_invites" in _tables(url)
