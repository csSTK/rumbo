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


def test_stays_migration_backfills_city_trip_destinations(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = _config(url)

    command.upgrade(config, "0026")
    assert "stays" not in _tables(url)

    place_city, place_road, place_empty = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    city, no_destination, road, empty_city = (uuid.uuid4() for _ in range(4))
    live_1, live_2, soft_deleted, other_trip_day, road_day = (uuid.uuid4() for _ in range(5))
    # Throwaway database, fixed UUID literals only.
    statements = [
        "INSERT INTO places (id, name, location, country_code, timezone) VALUES "  # noqa: S608
        f"('{place}', 'P', ST_GeogFromText('SRID=4326;POINT(-9 38)'), 'PT', 'Europe/Lisbon')"  # noqa: S608
        for place in (place_city, place_road, place_empty)
    ]
    statements += [
        "INSERT INTO trips (id, title, travel_style, destination_place_id) VALUES "  # noqa: S608
        f"('{city}', 'City', 'city_trip', '{place_city}')",  # noqa: S608
        "INSERT INTO trips (id, title, travel_style) VALUES "  # noqa: S608
        f"('{no_destination}', 'City no dest', 'city_trip')",  # noqa: S608
        "INSERT INTO trips (id, title, travel_style, destination_place_id) VALUES "  # noqa: S608
        f"('{road}', 'Road', 'road_trip', '{place_road}')",  # noqa: S608
        "INSERT INTO trips (id, title, travel_style, destination_place_id) VALUES "  # noqa: S608
        f"('{empty_city}', 'Empty city', 'city_trip', '{place_empty}')",  # noqa: S608
        # Two live days and one soft-deleted day for the city trip.
        f"INSERT INTO days (id, trip_id, position) VALUES ('{live_1}', '{city}', 0)",  # noqa: S608
        f"INSERT INTO days (id, trip_id, position) VALUES ('{live_2}', '{city}', 1)",  # noqa: S608
        "INSERT INTO days (id, trip_id, position, deleted_at) VALUES "  # noqa: S608
        f"('{soft_deleted}', '{city}', 2, now())",  # noqa: S608
        "INSERT INTO days (id, trip_id, position) VALUES "  # noqa: S608
        f"('{other_trip_day}', '{no_destination}', 0)",  # noqa: S608
        "INSERT INTO days (id, trip_id, position) VALUES "  # noqa: S608
        f"('{road_day}', '{road}', 0)",  # noqa: S608
    ]
    for sql in statements:
        asyncio.run(_run(url, sql))

    command.upgrade(config, "head")

    stays = _rows(
        url,
        "SELECT concat_ws('|', trip_id, place_id, position, nights) FROM stays",  # noqa: S608
    )
    assert stays == {
        f"{city}|{place_city}|0|2",
        f"{empty_city}|{place_empty}|0|1",
    }
    linked_days = _rows(url, "SELECT id FROM days WHERE stay_id IS NOT NULL")
    assert linked_days == {str(live_1), str(live_2)}
    assert _rows(url, "SELECT id FROM days WHERE stay_id IS NULL") == {
        str(soft_deleted),
        str(other_trip_day),
        str(road_day),
    }

    command.downgrade(config, "0026")
    assert "stays" not in _tables(url)
    assert (
        _rows(
            url,
            "SELECT column_name FROM information_schema.columns "
            "WHERE table_name = 'days' AND column_name = 'stay_id'",
        )
        == set()
    )

    command.upgrade(config, "head")
    assert "stays" in _tables(url)
