# ruff: noqa: S608  (raw seed SQL built from uuids generated in the test)
import asyncio
import uuid

from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url

from tests.helpers.migrations import BACKEND_DIR, _run


def test_timezone_migration_backfills_from_places_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    col = (
        "SELECT count(*) FROM information_schema.columns "
        "WHERE table_name = 'bookings' AND column_name = 'timezone'"
    )
    command.upgrade(config, "0043")
    assert asyncio.run(_run(url, col)) == ["0"]

    trip, place, with_place, without = (str(uuid.uuid4()) for _ in range(4))
    asyncio.run(
        _run(
            url, f"INSERT INTO trips (id, title, travel_style) VALUES ('{trip}', 'T', 'road_trip')"
        )
    )
    asyncio.run(
        _run(
            url,
            "INSERT INTO places (id, name, location, country_code, timezone) VALUES "
            f"('{place}', 'Tokyo', 'POINT(139.7 35.7)', 'JP', 'Asia/Tokyo')",
        )
    )
    for bid, pid in ((with_place, f"'{place}'"), (without, "NULL")):
        asyncio.run(
            _run(
                url,
                "INSERT INTO bookings (id, trip_id, type, start_place_id) "
                f"VALUES ('{bid}', '{trip}', 'flight', {pid})",
            )
        )

    command.upgrade(config, "0044")
    assert asyncio.run(_run(url, col)) == ["1"]
    got = asyncio.run(
        _run(
            url,
            "SELECT id || ':' || coalesce(timezone, '-') FROM bookings "
            f"WHERE id IN ('{with_place}', '{without}')",
        )
    )
    assert sorted(got) == sorted([f"{with_place}:Asia/Tokyo", f"{without}:-"])

    command.downgrade(config, "0043")
    assert asyncio.run(_run(url, col)) == ["0"]
