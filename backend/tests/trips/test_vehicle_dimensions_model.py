from decimal import Decimal

import pytest
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Trip
from tests.helpers.db import _trip

# (column, lowest allowed, highest allowed, one step below, one step above), metres or tonnes.
RANGES = [
    ("vehicle_height_m", "1.50", "4.50", "1.49", "4.51"),
    ("vehicle_width_m", "1.50", "3.00", "1.49", "3.01"),
    ("vehicle_length_m", "2.50", "20.00", "2.49", "20.01"),
    ("vehicle_weight_t", "0.5", "40.0", "0.4", "40.1"),
]


async def test_trip_vehicle_dimensions_default_to_null(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    assert trip.vehicle_height_m is None
    assert trip.vehicle_width_m is None
    assert trip.vehicle_length_m is None
    assert trip.vehicle_weight_t is None


async def test_trip_vehicle_dimensions_accept_boundary_values(db_session: AsyncSession) -> None:
    for column, low, high, _, _ in RANGES:
        for value in (low, high):
            async with db_session.begin_nested():
                trip = await _trip(db_session, **{column: Decimal(value)})
                assert getattr(trip, column) == Decimal(value)


async def test_trip_rejects_vehicle_dimensions_outside_range(db_session: AsyncSession) -> None:
    for column, _, _, below, above in RANGES:
        for value in (below, above):
            async with db_session.begin_nested():
                db_session.add(
                    Trip(title="Camper", travel_style="road_trip", **{column: Decimal(value)})
                )
                with pytest.raises(IntegrityError, match=f"ck_trips_{column}"):
                    await db_session.flush()
