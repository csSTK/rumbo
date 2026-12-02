# ruff: noqa: S608
import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError

from tests.helpers.migrations import BACKEND_DIR, _run

FUEL_COLUMNS = (
    "fuel_consumption_per_100",
    "fuel_price",
    "fuel_price_currency",
    "fuel_price_trip",
    "fuel_price_rate_date",
)
COLUMN_SQL = (
    "SELECT column_name || ' ' || is_nullable FROM information_schema.columns "
    "WHERE table_name = 'trips' AND column_name LIKE 'fuel_%' ORDER BY column_name"
)


def _migrated_url(database_url: str, revision: str) -> tuple[Config, str]:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    command.upgrade(config, revision)
    return config, url


def _insert_trip(url: str, extra_columns: str = "", extra_values: str = "") -> None:
    trip_id = uuid.uuid4()
    asyncio.run(
        _run(
            url,
            "INSERT INTO trips (id, title, travel_style"
            f"{extra_columns}) VALUES ('{trip_id}', 'T', 'road_trip'{extra_values})",
        )
    )


def test_fuel_columns_are_added_nullable_and_existing_trips_get_null(
    database_url: str,
) -> None:
    config, url = _migrated_url(database_url, "0056")
    _insert_trip(url)

    command.upgrade(config, "head")

    expected = [f"{column} YES" for column in sorted(FUEL_COLUMNS)]
    assert asyncio.run(_run(url, COLUMN_SQL)) == expected
    assert asyncio.run(
        _run(
            url,
            "SELECT count(*) FROM trips WHERE fuel_consumption_per_100 IS NOT NULL "
            "OR fuel_price IS NOT NULL OR fuel_price_currency IS NOT NULL "
            "OR fuel_price_trip IS NOT NULL OR fuel_price_rate_date IS NOT NULL",
        )
    ) == ["0"]


def test_fuel_columns_are_dropped_on_downgrade(database_url: str) -> None:
    config, url = _migrated_url(database_url, "head")
    assert len(asyncio.run(_run(url, COLUMN_SQL))) == len(FUEL_COLUMNS)

    command.downgrade(config, "0056")

    assert asyncio.run(_run(url, COLUMN_SQL)) == []


@pytest.mark.parametrize(
    "extra_columns, extra_values",
    [
        pytest.param(", fuel_consumption_per_100", ", 0", id="consumption_zero"),
        pytest.param(", fuel_consumption_per_100", ", -1", id="consumption_negative"),
        pytest.param(", fuel_consumption_per_100", ", 100.01", id="consumption_above_100"),
        pytest.param(", fuel_price, fuel_price_currency", ", 0, 'EUR'", id="price_zero"),
        pytest.param(", fuel_price, fuel_price_currency", ", -1.5, 'EUR'", id="price_negative"),
        pytest.param(", fuel_price", ", 1.8", id="price_without_currency"),
        pytest.param(", fuel_price_currency", ", 'EUR'", id="currency_without_price"),
    ],
)
def test_fuel_check_constraints_reject_invalid_values(
    database_url: str, extra_columns: str, extra_values: str
) -> None:
    _, url = _migrated_url(database_url, "head")

    with pytest.raises(IntegrityError):
        _insert_trip(url, extra_columns, extra_values)


def test_fuel_check_constraints_accept_valid_values(database_url: str) -> None:
    _, url = _migrated_url(database_url, "head")

    _insert_trip(
        url,
        ", fuel_consumption_per_100, fuel_price, fuel_price_currency",
        ", 6.5, 1.8, 'EUR'",
    )
    _insert_trip(url, ", fuel_consumption_per_100", ", 100")

    assert asyncio.run(_run(url, "SELECT count(*) FROM trips WHERE fuel_price IS NOT NULL")) == [
        "1"
    ]
