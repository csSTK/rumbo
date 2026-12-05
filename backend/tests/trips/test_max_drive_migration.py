# ruff: noqa: S608  (raw seed SQL built from uuids generated in the test)
import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError

from tests.helpers.migrations import BACKEND_DIR, _run

TRIP_SQL = (
    "INSERT INTO trips (id, title, travel_style, max_drive_minutes_per_day) "
    "VALUES ('{}', 'T', 'road_trip', {})"
)


def test_max_drive_migration_fixes_zero_values_and_round_trips(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    def run(sql: str) -> list[str]:
        return asyncio.run(_run(url, sql))

    zero, positive, unset = (str(uuid.uuid4()) for _ in range(3))
    command.upgrade(config, "0061")
    run(TRIP_SQL.format(zero, 0))
    run(TRIP_SQL.format(positive, 240))
    run(TRIP_SQL.format(unset, "NULL"))

    command.upgrade(config, "head")
    rows = run(
        "SELECT id || '|' || COALESCE(max_drive_minutes_per_day, -1) FROM trips "
        f"WHERE id IN ('{zero}', '{positive}', '{unset}')"
    )
    # -1 stands for NULL: a zero became NULL, 240 and NULL stay as they were.
    assert dict(row.split("|") for row in rows) == {zero: "-1", positive: "240", unset: "-1"}
    with pytest.raises(IntegrityError, match="ck_trips_max_drive_minutes_per_day"):
        run(TRIP_SQL.format(str(uuid.uuid4()), 0))

    command.downgrade(config, "0061")
    run(TRIP_SQL.format(str(uuid.uuid4()), 0))
    command.upgrade(config, "head")
