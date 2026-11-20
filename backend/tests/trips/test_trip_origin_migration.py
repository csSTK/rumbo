# ruff: noqa: S608  (raw seed SQL built from uuids generated in the test)
import asyncio
import uuid
from datetime import UTC, datetime
from typing import Any

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy import select
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Day, Place, RouteLeg, Stop, Trip
from tests.helpers.db import _place, _trip
from tests.helpers.migrations import BACKEND_DIR, _run

PLACE_SQL = (
    "INSERT INTO places (id, name, location, country_code, timezone) VALUES "
    "('{}', 'P', ST_GeogFromText('POINT(1 2)'), 'PT', 'Europe/Lisbon')"
)


def test_trip_origin_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)

    def count(sql: str) -> str:
        return asyncio.run(_run(url, sql))[0]

    origin_col = (
        "SELECT count(*) FROM information_schema.columns "
        "WHERE table_name = 'trips' AND column_name = 'origin_place_id'"
    )
    origin_end_col = (
        "SELECT count(*) FROM information_schema.columns "
        "WHERE table_name = 'route_legs' AND column_name = 'origin_end'"
    )
    nullable = (
        "SELECT count(*) FROM information_schema.columns WHERE table_name = 'route_legs' "
        "AND column_name IN ('from_stop_id', 'to_stop_id') AND is_nullable = 'YES'"
    )
    index = "SELECT count(*) FROM pg_indexes WHERE indexname = 'ix_trips_origin_place_id'"

    command.upgrade(config, "head")
    assert count(origin_col) == "1" and count(origin_end_col) == "1"
    assert count(nullable) == "2" and count(index) == "1"

    # Seed a trip with a regular leg and an origin leg; the downgrade removes only the latter.
    place, trip, day, a, b = (str(uuid.uuid4()) for _ in range(5))
    asyncio.run(_run(url, PLACE_SQL.format(place)))
    asyncio.run(
        _run(
            url, f"INSERT INTO trips (id, title, travel_style) VALUES ('{trip}', 'T', 'road_trip')"
        )
    )
    asyncio.run(
        _run(url, f"INSERT INTO days (id, trip_id, position) VALUES ('{day}', '{trip}', 0)")
    )
    for sid, pos in ((a, 0), (b, 1)):
        asyncio.run(
            _run(
                url,
                "INSERT INTO stops (id, day_id, position, place_id) "
                f"VALUES ('{sid}', '{day}', {pos}, '{place}')",
            )
        )
    leg = (
        "INSERT INTO route_legs (id, trip_id, from_stop_id, to_stop_id, origin_end, mode, "
        "distance_m, duration_s, computed_at) VALUES "
        f"('{{}}', '{trip}', {{}}, {{}}, {{}}, 'drive', 1, 1, now())"
    )
    asyncio.run(_run(url, leg.format(uuid.uuid4(), f"'{a}'", f"'{b}'", "NULL")))
    asyncio.run(_run(url, leg.format(uuid.uuid4(), "NULL", f"'{a}'", "'start'")))

    command.downgrade(config, "0041")
    assert count(origin_col) == "0" and count(origin_end_col) == "0"
    assert count(nullable) == "0" and count(index) == "0"
    assert count("SELECT count(*) FROM route_legs") == "1"

    command.upgrade(config, "head")
    assert count(origin_col) == "1" and count(nullable) == "2"


async def _stops(db: AsyncSession) -> tuple[Trip, Stop, Stop]:
    trip = await _trip(db)
    day = Day(trip_id=trip.id, position=0)
    db.add(day)
    await db.flush()
    place = await _place(db)
    a = Stop(day_id=day.id, position=0, place_id=place.id)
    b = Stop(day_id=day.id, position=1, place_id=place.id)
    db.add_all([a, b])
    await db.flush()
    return trip, a, b


def _leg(trip: Trip, from_stop: Stop | None, to_stop: Stop | None, end: str | None) -> RouteLeg:
    values: dict[str, Any] = {
        "trip_id": trip.id,
        "from_stop_id": from_stop.id if from_stop else None,
        "to_stop_id": to_stop.id if to_stop else None,
        "origin_end": end,
        "mode": "drive",
        "distance_m": 1000,
        "duration_s": 60,
        "computed_at": datetime.now(UTC),
    }
    return RouteLeg(**values)


async def test_origin_legs_with_valid_combinations_are_accepted(db_session: AsyncSession) -> None:
    trip, a, b = await _stops(db_session)
    db_session.add_all(
        [_leg(trip, a, b, None), _leg(trip, None, a, "start"), _leg(trip, b, None, "end")]
    )
    await db_session.flush()
    assert len((await db_session.scalars(select(RouteLeg))).all()) == 3


@pytest.mark.parametrize(
    ("from_idx", "to_idx", "end"),
    [
        (None, 0, None),  # no origin_end but a stop id missing
        (0, None, None),
        (None, None, None),
        (0, 1, "start"),  # origin_end set but both stop ids present
        (0, 1, "end"),
        (0, 1, "bogus"),
        (None, 0, "end"),  # wrong side missing
        (0, None, "start"),
        (None, None, "start"),
    ],
)
async def test_check_rejects_invalid_origin_end_combinations(
    db_session: AsyncSession, from_idx: int | None, to_idx: int | None, end: str | None
) -> None:
    trip, a, b = await _stops(db_session)
    stops = [a, b]
    leg = _leg(
        trip,
        stops[from_idx] if from_idx is not None else None,
        stops[to_idx] if to_idx is not None else None,
        end,
    )
    db_session.add(leg)
    with pytest.raises(IntegrityError, match="ck_route_legs_origin_end"):
        await db_session.flush()


async def test_deleting_origin_place_clears_trip_origin(db_session: AsyncSession) -> None:
    origin = await _place(db_session)
    trip = Trip(title="Alps", travel_style="road_trip", origin_place_id=origin.id)
    db_session.add(trip)
    await db_session.flush()
    await db_session.execute(Place.__table__.delete().where(Place.id == origin.id))
    await db_session.refresh(trip)
    assert trip.origin_place_id is None
