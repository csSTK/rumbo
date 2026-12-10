# ruff: noqa: S608  (test-only SQL built from generated UUIDs and constants)
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run, _tables

LEZ_TABLES = {"low_emission_zones", "lez_area_fetches"}


def _config(url: str) -> Config:
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    return config


def _scratch_url(database_url: str) -> str:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    return make_url(database_url).set(database=name).render_as_string(hide_password=False)


def _rows(url: str, sql: str) -> list[str]:
    return asyncio.run(_run(url, sql))


def _leg_column(url: str) -> list[str]:
    return _rows(
        url,
        "SELECT data_type || '|' || is_nullable FROM information_schema.columns "
        "WHERE table_name = 'route_legs' AND column_name = 'low_emission_zones'",
    )


def test_lez_migration_upgrades_and_downgrades(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)

    command.upgrade(config, "0067")
    assert not (LEZ_TABLES & _tables(url))
    assert _leg_column(url) == []

    command.upgrade(config, "head")
    assert LEZ_TABLES <= _tables(url)
    assert _leg_column(url) == ["jsonb|YES"]

    command.downgrade(config, "0067")
    assert not (LEZ_TABLES & _tables(url))
    assert _leg_column(url) == []
    # The earlier leg columns stay.
    assert _rows(
        url,
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'route_legs' "
        "AND column_name IN ('unpaved_m', 'has_ferry') ORDER BY 1",
    ) == ["has_ferry", "unpaved_m"]

    command.upgrade(config, "head")
    assert LEZ_TABLES <= _tables(url)


def test_lez_migration_creates_gist_and_unique_indexes(database_url: str) -> None:
    url = _scratch_url(database_url)
    command.upgrade(_config(url), "head")

    assert (
        _rows(
            url,
            "SELECT indexdef FROM pg_indexes WHERE tablename = 'low_emission_zones' "
            "AND indexname = 'ix_low_emission_zones_geom'",
        )
        and "USING gist (geom)"
        in _rows(
            url,
            "SELECT indexdef FROM pg_indexes WHERE indexname = 'ix_low_emission_zones_geom'",
        )[0]
    )
    assert _rows(
        url,
        "SELECT conname FROM pg_constraint WHERE conrelid = 'low_emission_zones'::regclass "
        "AND contype = 'u'",
    ) == ["uq_low_emission_zones_osm_ref"]
    assert _rows(
        url,
        "SELECT a.attname FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid "
        "AND a.attnum = ANY(i.indkey) WHERE i.indrelid = 'lez_area_fetches'::regclass "
        "AND i.indisprimary",
    ) == ["cell"]


def test_existing_route_legs_read_null_after_upgrade(database_url: str) -> None:
    url = _scratch_url(database_url)
    config = _config(url)
    command.upgrade(config, "0067")
    uid, tid, did, pid = (str(uuid.uuid4()) for _ in range(4))
    s1, s2, leg = (str(uuid.uuid4()) for _ in range(3))
    for sql in (
        f"INSERT INTO users (id, email, inbox_token) VALUES ('{uid}', 'lez@example.com', '{uid}')",
        f"INSERT INTO trips (id, title, travel_style, vehicle_profile) "
        f"VALUES ('{tid}', 'T', 'road_trip', 'car')",
        f"INSERT INTO places (id, name, location, country_code, timezone) "
        f"VALUES ('{pid}', 'P', 'SRID=4326;POINT(2 41)', 'ES', 'Europe/Madrid')",
        f"INSERT INTO days (id, trip_id, position) VALUES ('{did}', '{tid}', 0)",
        f"INSERT INTO stops (id, day_id, place_id, position) "
        f"VALUES ('{s1}', '{did}', '{pid}', 0), ('{s2}', '{did}', '{pid}', 1)",
        f"INSERT INTO route_legs (id, trip_id, from_stop_id, to_stop_id, mode, distance_m, "
        f"duration_s, computed_at) VALUES ('{leg}', '{tid}', '{s1}', '{s2}', 'drive', 1, 1, now())",
    ):
        _rows(url, sql)

    command.upgrade(config, "head")
    assert _rows(url, f"SELECT low_emission_zones IS NULL FROM route_legs WHERE id = '{leg}'") == [
        "True"
    ]
