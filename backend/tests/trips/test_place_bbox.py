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
