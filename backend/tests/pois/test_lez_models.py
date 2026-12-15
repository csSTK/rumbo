import datetime as dt

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.pois.models import LezAreaFetch, LowEmissionZone

NOW = dt.datetime(2026, 12, 7, 12, 0, tzinfo=dt.UTC)
SQUARE = [[[(2.0, 41.0), (2.1, 41.0), (2.1, 41.1), (2.0, 41.1), (2.0, 41.0)]]]


def _zone(osm_ref: str = "osm:relation/1", kind: str = "low_emission_zone") -> LowEmissionZone:
    return LowEmissionZone(
        osm_ref=osm_ref, kind=kind, country_code="ES", geom=SQUARE, fetched_at=NOW
    )


async def test_osm_ref_is_unique(db_session: AsyncSession) -> None:
    db_session.add(_zone())
    await db_session.flush()
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(_zone())
            await db_session.flush()


async def test_kind_check_rejects_other_values(db_session: AsyncSession) -> None:
    with pytest.raises(IntegrityError):
        async with db_session.begin_nested():
            db_session.add(_zone("osm:way/2", kind="congestion"))
            await db_session.flush()


async def test_limited_traffic_kind_is_accepted(db_session: AsyncSession) -> None:
    db_session.add(_zone("osm:way/3", kind="limited_traffic"))
    await db_session.flush()


async def test_multipolygon_round_trips(db_session: AsyncSession) -> None:
    two = [*SQUARE, [[(3.0, 40.0), (3.1, 40.0), (3.1, 40.1), (3.0, 40.0)]]]
    zone = _zone("osm:relation/4")
    zone.geom = two
    db_session.add(zone)
    await db_session.flush()
    db_session.expire_all()
    loaded = (
        await db_session.execute(
            select(LowEmissionZone).where(LowEmissionZone.osm_ref == "osm:relation/4")
        )
    ).scalar_one()
    assert loaded.geom == two
    assert loaded.name is None
    assert loaded.website is None


async def test_area_fetch_defaults_to_not_failed(db_session: AsyncSession) -> None:
    db_session.add(LezAreaFetch(cell="2:41", fetched_at=NOW))
    await db_session.flush()
    row = (await db_session.execute(select(LezAreaFetch))).scalar_one()
    assert row.cell == "2:41"
    assert row.failed is False
