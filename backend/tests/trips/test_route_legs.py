import uuid
from datetime import UTC, datetime
from typing import Any

import pytest
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Day, RouteLeg, Stop, Trip
from tests.helpers.db import _place, _trip


async def _two_stops(db: AsyncSession) -> tuple[Trip, Stop, Stop]:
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


def _leg(trip: Trip, a: Stop, b: Stop, **kw: Any) -> RouteLeg:
    values: dict[str, Any] = {
        "trip_id": trip.id,
        "from_stop_id": a.id,
        "to_stop_id": b.id,
        "mode": "drive",
        "distance_m": 1000,
        "duration_s": 60,
        "computed_at": datetime.now(UTC),
    }
    return RouteLeg(**{**values, **kw})


async def test_route_leg_roundtrips_geometry_and_toll_countries(db_session: AsyncSession) -> None:
    trip, a, b = await _two_stops(db_session)
    line = [(-9.14, 38.72), (-8.9, 39.5), (-8.61, 41.15)]
    leg = _leg(trip, a, b, geometry=line, toll_countries=["PT", "ES"])
    db_session.add(leg)
    await db_session.flush()
    db_session.expire_all()
    loaded = (await db_session.execute(select(RouteLeg))).scalar_one()
    assert loaded.geometry == line
    assert loaded.toll_countries == ["PT", "ES"]
    assert loaded.version == 1 and loaded.deleted_at is None


async def test_route_leg_defaults_nullable_geometry_and_empty_tolls(
    db_session: AsyncSession,
) -> None:
    trip, a, b = await _two_stops(db_session)
    leg = _leg(trip, a, b)
    db_session.add(leg)
    await db_session.flush()
    db_session.expire_all()
    loaded = (await db_session.execute(select(RouteLeg))).scalar_one()
    assert loaded.geometry is None
    assert loaded.toll_countries == []


async def test_route_leg_rejects_unknown_mode_and_negative_values(
    db_session: AsyncSession,
) -> None:
    trip, a, b = await _two_stops(db_session)
    for kw in ({"mode": "teleport"}, {"distance_m": -1}, {"duration_s": -1}):
        async with db_session.begin_nested():
            db_session.add(_leg(trip, a, b, **kw))
            with pytest.raises(IntegrityError):
                await db_session.flush()


async def test_route_leg_is_unique_per_stop_pair_until_soft_deleted(
    db_session: AsyncSession,
) -> None:
    trip, a, b = await _two_stops(db_session)
    first = _leg(trip, a, b)
    db_session.add(first)
    await db_session.flush()
    async with db_session.begin_nested():
        db_session.add(_leg(trip, a, b))
        with pytest.raises(IntegrityError):
            await db_session.flush()
    first.deleted_at = datetime.now(UTC)
    await db_session.flush()
    db_session.add(_leg(trip, a, b))
    await db_session.flush()


async def test_route_leg_cascades_with_trip_and_stop(db_session: AsyncSession) -> None:
    trip, a, b = await _two_stops(db_session)
    leg = _leg(trip, a, b, id=uuid.uuid4())
    db_session.add(leg)
    await db_session.flush()
    await db_session.delete(b)
    await db_session.flush()
    db_session.expire_all()
    assert (await db_session.execute(select(RouteLeg))).first() is None


async def test_route_leg_surface_and_ferry_default_to_null(db_session: AsyncSession) -> None:
    trip, a, b = await _two_stops(db_session)
    db_session.add(_leg(trip, a, b))
    await db_session.flush()
    db_session.expire_all()
    loaded = (await db_session.execute(select(RouteLeg))).scalar_one()
    assert loaded.unpaved_m is None
    assert loaded.has_ferry is None


async def test_route_leg_accepts_zero_and_rejects_negative_unpaved_metres(
    db_session: AsyncSession,
) -> None:
    trip, a, b = await _two_stops(db_session)
    async with db_session.begin_nested():
        db_session.add(_leg(trip, a, b, unpaved_m=0, has_ferry=True))
        await db_session.flush()
    async with db_session.begin_nested():
        db_session.add(_leg(trip, a, b, unpaved_m=-1))
        with pytest.raises(IntegrityError, match="ck_route_legs_unpaved_m"):
            await db_session.flush()
