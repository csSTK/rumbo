# ruff: noqa: S608  (raw seed SQL built from uuids generated in the test)
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run

TRIP_COLUMNS = (
    "SELECT count(*) FROM information_schema.columns "
    "WHERE table_name = 'trips' AND column_name IN "
    "('vehicle_height_m', 'vehicle_width_m', 'vehicle_length_m', 'vehicle_weight_t')"
)
LEG_COLUMNS = (
    "SELECT count(*) FROM information_schema.columns "
    "WHERE table_name = 'route_legs' AND column_name IN ('unpaved_m', 'has_ferry')"
)


def test_camper_dimensions_and_leg_surface_migration_upgrades_and_downgrades(
    database_url: str,
) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "head")
    assert asyncio.run(_run(url, TRIP_COLUMNS)) == ["4"]
    assert asyncio.run(_run(url, LEG_COLUMNS)) == ["2"]

    command.downgrade(config, "0056")
    assert asyncio.run(_run(url, TRIP_COLUMNS)) == ["0"]
    assert asyncio.run(_run(url, LEG_COLUMNS)) == ["0"]

    command.upgrade(config, "head")
    assert asyncio.run(_run(url, TRIP_COLUMNS)) == ["4"]
    assert asyncio.run(_run(url, LEG_COLUMNS)) == ["2"]


def test_existing_trip_and_leg_rows_keep_null_dimensions_and_surface(
    database_url: str,
) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    command.upgrade(config, "0056")
    trip_id, place_id, day_id, stop_a, stop_b, leg_id = (str(uuid.uuid4()) for _ in range(6))
    seed = [
        f"INSERT INTO trips (id, title, travel_style) "
        f"VALUES ('{trip_id}', 'Old trip', 'road_trip')",
        f"INSERT INTO places (id, name, location, country_code, timezone) VALUES ('{place_id}', "
        "'Lisbon', ST_GeogFromText('SRID=4326;POINT(-9.14 38.72)'), 'PT', 'Europe/Lisbon')",
        f"INSERT INTO days (id, trip_id, position) VALUES ('{day_id}', '{trip_id}', 0)",
        f"INSERT INTO stops (id, day_id, position, place_id) VALUES "
        f"('{stop_a}', '{day_id}', 0, '{place_id}'), ('{stop_b}', '{day_id}', 1, '{place_id}')",
        f"INSERT INTO route_legs (id, trip_id, from_stop_id, to_stop_id, mode, distance_m, "
        f"duration_s, computed_at) VALUES ('{leg_id}', '{trip_id}', '{stop_a}', '{stop_b}', "
        "'drive', 1000, 60, now())",
    ]
    for statement in seed:
        asyncio.run(_run(url, statement))

    command.upgrade(config, "head")
    trip_row = asyncio.run(
        _run(
            url,
            "SELECT (vehicle_height_m IS NULL AND vehicle_width_m IS NULL "
            "AND vehicle_length_m IS NULL AND vehicle_weight_t IS NULL) "
            f"FROM trips WHERE id = '{trip_id}'",
        )
    )
    assert trip_row == ["True"]
    leg_row = asyncio.run(
        _run(
            url,
            "SELECT (unpaved_m IS NULL AND has_ferry IS NULL) "
            f"FROM route_legs WHERE id = '{leg_id}'",
        )
    )
    assert leg_row == ["True"]
