import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Day, Stay
from tests.helpers.db import _place, _trip


async def test_stay_defaults_and_optional_notes(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    stay = Stay(trip_id=trip.id, place_id=place.id, position=0, nights=2)
    db_session.add(stay)
    await db_session.flush()
    assert stay.version == 1
    assert stay.deleted_at is None
    assert stay.notes is None
    assert stay.created_at is not None and stay.updated_at is not None


@pytest.mark.parametrize("nights", [0, -1])
async def test_stay_nights_must_be_at_least_one(db_session: AsyncSession, nights: int) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    db_session.add(Stay(trip_id=trip.id, place_id=place.id, position=0, nights=nights))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_stay_position_not_negative(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    db_session.add(Stay(trip_id=trip.id, place_id=place.id, position=-1, nights=1))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_stay_position_unique_per_trip(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    other = await _trip(db_session)
    place = await _place(db_session)
    db_session.add_all(
        [
            Stay(trip_id=trip.id, place_id=place.id, position=0, nights=1),
            Stay(trip_id=other.id, place_id=place.id, position=0, nights=1),
        ]
    )
    await db_session.flush()
    db_session.add(Stay(trip_id=trip.id, place_id=place.id, position=0, nights=3))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_stay_position_reusable_after_soft_delete(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    old = Stay(trip_id=trip.id, place_id=place.id, position=0, nights=1)
    db_session.add(old)
    await db_session.flush()
    old.deleted_at = datetime.now(UTC)
    await db_session.flush()
    db_session.add(Stay(trip_id=trip.id, place_id=place.id, position=0, nights=2))
    await db_session.flush()


async def test_stay_requires_existing_place(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    db_session.add(Stay(trip_id=trip.id, place_id=uuid.uuid4(), position=0, nights=1))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_place_referenced_by_stay_cannot_be_deleted(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    db_session.add(Stay(trip_id=trip.id, place_id=place.id, position=0, nights=1))
    await db_session.flush()
    with pytest.raises(IntegrityError):
        await db_session.execute(text("DELETE FROM places WHERE id = :id"), {"id": place.id})


async def test_deleting_trip_cascades_to_stays(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    db_session.add(Stay(trip_id=trip.id, place_id=place.id, position=0, nights=1))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM trips WHERE id = :id"), {"id": trip.id})
    assert (await db_session.execute(text("SELECT count(*) FROM stays"))).scalar_one() == 0


async def test_deleting_stay_sets_day_stay_id_null(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    stay = Stay(trip_id=trip.id, place_id=place.id, position=0, nights=1)
    db_session.add(stay)
    await db_session.flush()
    day = Day(trip_id=trip.id, position=0, stay_id=stay.id)
    db_session.add(day)
    await db_session.flush()
    await db_session.execute(text("DELETE FROM stays WHERE id = :id"), {"id": stay.id})
    await db_session.refresh(day)
    assert day.stay_id is None


async def test_day_stay_id_is_optional(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    assert day.stay_id is None
