import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables


def _config(url: str) -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def _rows(url: str, sql: str) -> set[str]:
    return set(asyncio.run(_run(url, sql)))


def test_lodgings_migration_adds_table_and_day_column_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = _config(url)

    command.upgrade(config, "0040")
    assert "lodgings" not in _tables(url)
    assert (
        _rows(
            url,
            "SELECT column_name FROM information_schema.columns "
            "WHERE table_name = 'days' AND column_name = 'lodging_id'",
        )
        == set()
    )

    # A day that exists before the migration keeps its row and gets no lodging.
    trip, day = uuid.uuid4(), uuid.uuid4()
    # Throwaway database, fixed UUID literals only.
    trip_sql = f"INSERT INTO trips (id, title, travel_style) VALUES ('{trip}', 'T', 'road_trip')"  # noqa: S608
    day_sql = f"INSERT INTO days (id, trip_id, position) VALUES ('{day}', '{trip}', 0)"  # noqa: S608
    asyncio.run(_run(url, trip_sql))
    asyncio.run(_run(url, day_sql))

    command.upgrade(config, "head")

    assert "lodgings" in _tables(url)
    assert _rows(url, "SELECT count(*) FROM days WHERE lodging_id IS NOT NULL") == {"0"}

    indexes = _rows(
        url,
        "SELECT indexname FROM pg_indexes WHERE tablename IN ('lodgings', 'days') "
        "AND indexname IN ('ix_lodgings_trip_id', 'ix_lodgings_place_id', "
        "'ix_lodgings_booking_id', 'ix_days_lodging_id')",
    )
    assert indexes == {
        "ix_lodgings_trip_id",
        "ix_lodgings_place_id",
        "ix_lodgings_booking_id",
        "ix_days_lodging_id",
    }

    foreign_keys = _rows(
        url,
        "SELECT conname::text || ':' || confdeltype::text FROM pg_constraint "
        "WHERE contype = 'f' AND conrelid IN ('lodgings'::regclass, 'days'::regclass) "
        "AND conname LIKE '%lodging%'",
    )
    # confdeltype: c = CASCADE, n = SET NULL, a = NO ACTION
    assert foreign_keys == {
        "fk_lodgings_trip_id_trips:c",
        "fk_lodgings_place_id_places:a",
        "fk_lodgings_booking_id_bookings:n",
        "fk_days_lodging_id_lodgings:n",
    }

    command.downgrade(config, "0040")
    assert "lodgings" not in _tables(url)
    assert (
        _rows(
            url,
            "SELECT column_name FROM information_schema.columns "
            "WHERE table_name = 'days' AND column_name = 'lodging_id'",
        )
        == set()
    )
    assert _rows(url, f"SELECT id FROM days WHERE id = '{day}'") == {str(day)}  # noqa: S608

    command.upgrade(config, "head")
    assert "lodgings" in _tables(url)
