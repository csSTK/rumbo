# ruff: noqa: S608  (raw seed SQL built from uuids generated in the test)
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run


def test_opening_hours_checked_at_migration_adds_column_and_index_and_downgrades(
    database_url: str,
) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    def run(sql: str) -> list[str]:
        return asyncio.run(_run(url, sql))

    column_sql = (
        "SELECT is_nullable || ':' || coalesce(column_default, '-') "
        "FROM information_schema.columns "
        "WHERE table_name = 'places' AND column_name = 'opening_hours_checked_at'"
    )
    index_sql = (
        "SELECT indexdef FROM pg_indexes WHERE tablename = 'places' "
        "AND indexname = 'ix_places_opening_hours_missing'"
    )

    command.upgrade(config, "0074")
    assert run(column_sql) == []

    # A place that exists before the migration keeps its row and gets no timestamp.
    place = str(uuid.uuid4())
    run(
        "INSERT INTO places (id, name, location, country_code, timezone) VALUES "
        f"('{place}', 'Museu', "
        "ST_GeogFromText('SRID=4326;POINT(-9.14 38.72)'), 'PT', 'Europe/Lisbon')"
    )

    command.upgrade(config, "0075")

    assert run(column_sql) == ["YES:-"]
    # _run renders NULL as "None".
    assert run(f"SELECT opening_hours_checked_at FROM places WHERE id = '{place}'") == ["None"]
    indexes = run(index_sql)
    assert len(indexes) == 1
    assert "WHERE (opening_hours IS NULL)" in indexes[0]

    command.downgrade(config, "0074")

    assert run(column_sql) == []
    assert run(index_sql) == []
    assert run(f"SELECT name FROM places WHERE id = '{place}'") == ["Museu"]

    command.upgrade(config, "head")
    assert run(column_sql) == ["YES:-"]
