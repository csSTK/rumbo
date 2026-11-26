import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import delete, select
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.trips.models import Trip
from rumbo.wishlist.models import WishlistItem
from tests.helpers.db import _place, _trip


async def _user(db: AsyncSession, email: str) -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


async def _setup(db: AsyncSession) -> tuple[Trip, uuid.UUID]:
    trip = await _trip(db)
    place = await _place(db)
    return trip, place.id


def _item(trip: Trip, place_id: uuid.UUID, **kwargs: object) -> WishlistItem:
    values: dict[str, object] = {"trip_id": trip.id, "place_id": place_id, "position": 0}
    return WishlistItem(**(values | kwargs))


async def test_item_defaults_and_roundtrip(db_session: AsyncSession) -> None:
    trip, place_id = await _setup(db_session)
    user = await _user(db_session, "a@example.com")
    item_id = uuid.uuid4()
    item = _item(
        trip,
        place_id,
        id=item_id,
        note="Open till late",
        category="food",
        added_by_user_id=user.id,
    )
    db_session.add(item)
    await db_session.flush()
    await db_session.refresh(item)
    assert item.id == item_id
    assert item.version == 1 and item.deleted_at is None
    assert item.note == "Open till late"
    assert item.category == "food"
    assert item.added_by_user_id == user.id


async def test_note_category_and_adder_are_optional(db_session: AsyncSession) -> None:
    trip, place_id = await _setup(db_session)
    item = _item(trip, place_id)
    db_session.add(item)
    await db_session.flush()
    assert item.note is None
    assert item.category is None
    assert item.added_by_user_id is None


async def test_note_up_to_2000_characters_is_allowed(db_session: AsyncSession) -> None:
    trip, place_id = await _setup(db_session)
    item = _item(trip, place_id, note="n" * 2000)
    db_session.add(item)
    await db_session.flush()
    assert item.note is not None and len(item.note) == 2000


async def test_note_over_2000_characters_violates_note_length(db_session: AsyncSession) -> None:
    trip, place_id = await _setup(db_session)
    db_session.add(_item(trip, place_id, note="n" * 2001))
    with pytest.raises(IntegrityError) as excinfo:
        await db_session.flush()
    assert "ck_wishlist_items_note_length" in str(excinfo.value)


async def test_negative_position_violates_position_check(db_session: AsyncSession) -> None:
    trip, place_id = await _setup(db_session)
    db_session.add(_item(trip, place_id, position=-1))
    with pytest.raises(IntegrityError) as excinfo:
        await db_session.flush()
    assert "ck_wishlist_items_position" in str(excinfo.value)


async def test_category_over_50_characters_is_refused_by_the_column_type(
    db_session: AsyncSession,
) -> None:
    # String(50) makes the database reject the value (varchar(50)) before the CHECK is evaluated.
    trip, place_id = await _setup(db_session)
    db_session.add(_item(trip, place_id, category="c" * 51))
    with pytest.raises(DBAPIError) as excinfo:
        await db_session.flush()
    assert "character varying(50)" in str(excinfo.value)


async def test_place_is_required(db_session: AsyncSession) -> None:
    trip, _ = await _setup(db_session)
    db_session.add(WishlistItem(trip_id=trip.id, place_id=None, position=0))  # type: ignore[arg-type]
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_position_is_unique_per_trip(db_session: AsyncSession) -> None:
    trip, place_id = await _setup(db_session)
    db_session.add(_item(trip, place_id, position=0))
    await db_session.flush()
    db_session.add(_item(trip, place_id, position=0))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_same_position_is_allowed_in_another_trip(db_session: AsyncSession) -> None:
    trip, place_id = await _setup(db_session)
    other = await _trip(db_session)
    db_session.add(_item(trip, place_id, position=0))
    db_session.add(_item(other, place_id, position=0))
    await db_session.flush()


async def test_soft_deleted_item_frees_its_position(db_session: AsyncSession) -> None:
    trip, place_id = await _setup(db_session)
    first = _item(trip, place_id, position=0)
    db_session.add(first)
    await db_session.flush()
    first.deleted_at = datetime(2027, 6, 1, tzinfo=UTC)
    await db_session.flush()
    db_session.add(_item(trip, place_id, position=0))
    await db_session.flush()


async def test_deleting_trip_deletes_its_items(db_session: AsyncSession) -> None:
    trip, place_id = await _setup(db_session)
    db_session.add(_item(trip, place_id))
    await db_session.flush()
    await db_session.execute(delete(Trip).where(Trip.id == trip.id))
    remaining = await db_session.execute(
        select(WishlistItem.id).where(WishlistItem.trip_id == trip.id)
    )
    assert remaining.first() is None


async def test_deleting_adding_user_keeps_item_without_adder(db_session: AsyncSession) -> None:
    trip, place_id = await _setup(db_session)
    user = await _user(db_session, "b@example.com")
    item = _item(trip, place_id, added_by_user_id=user.id)
    db_session.add(item)
    await db_session.flush()
    await db_session.execute(delete(User).where(User.id == user.id))
    await db_session.refresh(item)
    assert item.added_by_user_id is None
