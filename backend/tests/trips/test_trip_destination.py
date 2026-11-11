import uuid

import pytest
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Place
from tests.helpers.db import _place, _trip


async def test_destination_can_be_set_and_is_optional(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    assert trip.destination_place_id is None

    place = await _place(db_session, name="Lisboa")
    trip.destination_place_id = place.id
    await db_session.flush()
    await db_session.refresh(trip)
    assert trip.destination_place_id == place.id


async def test_deleting_destination_place_sets_it_to_null(db_session: AsyncSession) -> None:
    place = await _place(db_session, name="Porto")
    trip = await _trip(db_session, destination_place_id=place.id)
    await db_session.delete(place)
    await db_session.flush()
    await db_session.refresh(trip)
    assert trip.destination_place_id is None
    assert await db_session.get(Place, place.id) is None


async def test_destination_must_reference_existing_place(db_session: AsyncSession) -> None:
    with pytest.raises(IntegrityError):
        await _trip(db_session, destination_place_id=uuid.uuid4())
