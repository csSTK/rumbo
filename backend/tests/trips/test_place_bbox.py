import asyncio
import uuid

import pytest
from alembic import command
from alembic.config import Config
from sqlalchemy.engine import make_url
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Place
from tests.helpers.migrations import BACKEND_DIR, _run


def _place(**kwargs: object) -> Place:
    return Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
        **kwargs,
    )


async def test_place_bbox_round_trips(db_session: AsyncSession) -> None:
    place = _place(bbox=(-9.3, 38.6, -8.9, 38.9))
    db_session.add(place)
    await db_session.commit()
    await db_session.refresh(place)
    assert place.bbox == (-9.3, 38.6, -8.9, 38.9)


async def test_place_bbox_defaults_to_none(db_session: AsyncSession) -> None:
    place = _place()
    db_session.add(place)
    await db_session.commit()
    assert place.bbox is None


async def test_database_rejects_inverted_bbox(db_session: AsyncSession) -> None:
    db_session.add(_place(bbox=(-8.9, 38.6, -9.3, 38.9)))
    with pytest.raises(IntegrityError):
        await db_session.commit()
    await db_session.rollback()


FIJI = (177.2, -17.0, -179.8, -16.0)  # crosses the antimeridian


async def test_antimeridian_bbox_round_trips(db_session: AsyncSession) -> None:
    place = _place(bbox=FIJI)
    db_session.add(place)
    await db_session.commit()
    await db_session.refresh(place)
    assert place.bbox == FIJI


@pytest.mark.parametrize(
    "bbox",
    [
        (-8.9, 38.6, -9.3, 38.9),  # inverted, wrapped width ~360
        (10.0, 38.6, 10.0, 38.9),  # zero width
    ],
)
async def test_database_rejects_inverted_or_empty_lon_range(
    db_session: AsyncSession, bbox: tuple[float, float, float, float]
) -> None:
    db_session.add(_place(bbox=bbox))
    with pytest.raises(IntegrityError):
        await db_session.commit()
    await db_session.rollback()


async def test_database_rejects_crossing_bbox_wider_than_half_the_globe(
    db_session: AsyncSession,
) -> None:
    db_session.add(_place(bbox=(100.0, -1.0, -100.0, 1.0)))  # wrapped width 160: allowed
    await db_session.commit()
    db_session.add(_place(bbox=(50.0, -1.0, -100.0, 1.0)))  # wrapped width 210: rejected
    with pytest.raises(IntegrityError):
        await db_session.commit()
    await db_session.rollback()


async def test_database_rejects_partial_bbox(db_session: AsyncSession) -> None:
    db_session.add(_place(bbox_min_lon=-9.3))
    with pytest.raises(IntegrityError):
        await db_session.commit()
    await db_session.rollback()


def test_place_bbox_migration_upgrades_and_downgrades(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    cols_sql = (
        "SELECT string_agg(column_name, ',' ORDER BY column_name) FROM information_schema.columns "
        "WHERE table_name = 'places' AND column_name LIKE 'bbox_%'"
    )

    command.upgrade(config, "head")
    assert asyncio.run(_run(url, cols_sql))[0].count("bbox_") == 4

    command.downgrade(config, "0035")
    assert asyncio.run(_run(url, cols_sql))[0] == "None"

    command.upgrade(config, "head")
    assert asyncio.run(_run(url, cols_sql))[0].count("bbox_") == 4


def test_antimeridian_migration_downgrade_drops_crossing_boxes(database_url: str) -> None:
    name = f"mig_{uuid.uuid4().hex[:8]}"
    asyncio.run(_run(database_url, f'CREATE DATABASE "{name}"'))
    url = make_url(database_url).set(database=name).render_as_string(hide_password=False)
    config = Config(str(BACKEND_DIR / "alembic.ini"))
    config.set_main_option("script_location", str(BACKEND_DIR / "migrations"))
    config.set_main_option("sqlalchemy.url", url)
    insert = (
        "INSERT INTO places (id, name, location, country_code, timezone, external_ref,"
        " bbox_min_lon, bbox_min_lat, bbox_max_lon, bbox_max_lat) VALUES"
        " (gen_random_uuid(), 'Fiji', ST_SetSRID(ST_MakePoint(178, -17), 4326)::geography,"
        " 'FJ', 'Pacific/Fiji', 'osm:fiji', 177.2, -17, -179.8, -16)"
    )
    count = "SELECT count(*) FROM places WHERE bbox_min_lon IS NOT NULL"

    command.upgrade(config, "0040")
    asyncio.run(_run(url, insert))
    assert asyncio.run(_run(url, count))[0] == "1"

    command.downgrade(config, "0039")
    assert asyncio.run(_run(url, count))[0] == "0"
