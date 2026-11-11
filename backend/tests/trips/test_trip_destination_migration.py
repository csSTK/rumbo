import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run


def test_trip_destination_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    column_sql = (
        "SELECT count(*) FROM information_schema.columns "
        "WHERE table_name = 'trips' AND column_name = 'destination_place_id'"
    )
    index_sql = (
        "SELECT count(*) FROM pg_indexes WHERE tablename = 'trips' "
        "AND indexname = 'ix_trips_destination_place_id'"
    )

    command.upgrade(config, "head")
    assert asyncio.run(_run(url, column_sql)) == ["1"]
    assert asyncio.run(_run(url, index_sql)) == ["1"]

    command.downgrade(config, "0025")
    assert asyncio.run(_run(url, column_sql)) == ["0"]
    assert asyncio.run(_run(url, index_sql)) == ["0"]

    command.upgrade(config, "head")
    assert asyncio.run(_run(url, column_sql)) == ["1"]
