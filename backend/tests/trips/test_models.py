import uuid
from datetime import date

import pytest
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.trips.models import Day, Place, Stop, Trip, TripMember


async def _user(db: AsyncSession, email: str = "a@example.com") -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


async def _trip(db: AsyncSession, **kwargs: object) -> Trip:
    trip = Trip(title="Portugal", travel_style="road_trip", **kwargs)
    db.add(trip)
    await db.flush()
    return trip


async def _place(db: AsyncSession, name: str = "Cabo da Roca", **kwargs: object) -> Place:
    place = Place(
        name=name,
        location=(-9.5, 38.78),
        country_code="PT",
        timezone="Europe/Lisbon",
        **kwargs,
    )
    db.add(place)
    await db.flush()
    return place


async def test_trip_defaults_and_client_generated_id(db_session: AsyncSession) -> None:
    client_id = uuid.uuid4()
    trip = Trip(id=client_id, title="Alps", travel_style="backpacking")
    db_session.add(trip)
    await db_session.flush()
    assert trip.id == client_id
    assert trip.version == 1
    assert trip.deleted_at is None
    assert trip.created_at is not None and trip.updated_at is not None
    assert trip.start_date is None and trip.vehicle_profile is None


async def test_trip_optional_fields_roundtrip(db_session: AsyncSession) -> None:
    trip = await _trip(
        db_session,
        start_date=date(2027, 5, 1),
        end_date=date(2027, 5, 10),
        vehicle_profile="camper",
        max_drive_minutes_per_day=240,
        ev_range_km=300,
        daily_budget_minor=5000,
        daily_budget_currency="EUR",
        cover_image_url="https://example.com/c.jpg",
    )
    assert trip.daily_budget_minor == 5000


@pytest.mark.parametrize(
    "bad",
    [
        {"travel_style": "cruise"},
        {"vehicle_profile": "boat"},
        {"max_drive_minutes_per_day": -1},
        {"daily_budget_minor": -5},
    ],
)
async def test_trip_rejects_invalid_values(
    db_session: AsyncSession, bad: dict[str, object]
) -> None:
    values: dict[str, object] = {"title": "x", "travel_style": "road_trip"} | bad
    db_session.add(Trip(**values))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_version_increments_on_each_update(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    trip.title = "Spain"
    await db_session.flush()
    assert trip.version == 2
    trip.title = "Italy"
    await db_session.flush()
    assert trip.version == 3


async def test_member_primary_key_is_trip_and_user(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    trip = await _trip(db_session)
    db_session.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    await db_session.flush()
    db_session.add(TripMember(trip_id=trip.id, user_id=user.id, role="viewer"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_member_role_is_checked(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    trip = await _trip(db_session)
    db_session.add(TripMember(trip_id=trip.id, user_id=user.id, role="admin"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_deleting_trip_cascades_to_members_days_stops(db_session: AsyncSession) -> None:
    user = await _user(db_session)
    trip = await _trip(db_session)
    place = await _place(db_session)
    db_session.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    db_session.add(Stop(day_id=day.id, position=0, place_id=place.id))
    await db_session.flush()
    await db_session.execute(text("DELETE FROM trips WHERE id = :id"), {"id": trip.id})
    for model in (TripMember, Day, Stop):
        assert (await db_session.execute(select(model))).first() is None
    assert (await db_session.execute(select(Place))).first() is not None


async def test_day_position_unique_per_trip(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    other = await _trip(db_session)
    db_session.add_all([Day(trip_id=trip.id, position=0), Day(trip_id=other.id, position=0)])
    await db_session.flush()
    db_session.add(Day(trip_id=trip.id, position=0))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_day_position_reusable_after_soft_delete(db_session: AsyncSession) -> None:
    from datetime import UTC, datetime

    trip = await _trip(db_session)
    old = Day(trip_id=trip.id, position=0)
    db_session.add(old)
    await db_session.flush()
    old.deleted_at = datetime.now(UTC)
    await db_session.flush()
    db_session.add(Day(trip_id=trip.id, position=0))
    await db_session.flush()


async def test_day_position_not_negative(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    db_session.add(Day(trip_id=trip.id, position=-1))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_stop_position_unique_per_day_and_enums_checked(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    stop = Stop(day_id=day.id, position=0, place_id=place.id)
    db_session.add(stop)
    await db_session.flush()
    assert stop.kind == "other" and stop.source == "manual"
    db_session.add(Stop(day_id=day.id, position=0, place_id=place.id))
    with pytest.raises(IntegrityError):
        await db_session.flush()


@pytest.mark.parametrize("bad", [{"kind": "spa"}, {"source": "magic"}, {"duration_minutes": -1}])
async def test_stop_rejects_invalid_values(
    db_session: AsyncSession, bad: dict[str, object]
) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    db_session.add(Stop(day_id=day.id, position=0, place_id=place.id, **bad))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_stop_requires_existing_place(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    db_session.add(Stop(day_id=day.id, position=0, place_id=uuid.uuid4()))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_overnight_stop_is_set_null_when_stop_deleted(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = await _place(db_session)
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    stop = Stop(day_id=day.id, position=0, place_id=place.id, kind="sleep")
    db_session.add(stop)
    await db_session.flush()
    day.overnight_stop_id = stop.id
    await db_session.flush()
    await db_session.execute(text("DELETE FROM stops WHERE id = :id"), {"id": stop.id})
    await db_session.refresh(day)
    assert day.overnight_stop_id is None
