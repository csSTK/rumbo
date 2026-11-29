import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import delete, select
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.checklist.models import ChecklistItem
from rumbo.trips.models import Trip, TripMember


async def _user(db: AsyncSession, email: str) -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


async def _trip(db: AsyncSession, *members: User) -> Trip:
    trip = Trip(title="Iceland", travel_style="road_trip")
    db.add(trip)
    await db.flush()
    for user in members:
        db.add(TripMember(trip_id=trip.id, user_id=user.id, role="editor"))
    await db.flush()
    return trip


def _item(trip: Trip, **kwargs: object) -> ChecklistItem:
    values: dict[str, object] = {"trip_id": trip.id, "title": "Passport", "position": 0}
    return ChecklistItem(**(values | kwargs))


async def _setup(db: AsyncSession) -> tuple[User, User, Trip]:
    a = await _user(db, "a@example.com")
    b = await _user(db, "b@example.com")
    trip = await _trip(db, a, b)
    return a, b, trip


async def test_item_defaults_and_roundtrip(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    item_id = uuid.uuid4()
    item = _item(trip, id=item_id, category="documents", assignee_user_id=a.id)
    db_session.add(item)
    await db_session.flush()
    assert item.id == item_id
    assert item.version == 1 and item.deleted_at is None
    assert item.category == "documents"
    assert item.assignee_user_id == a.id
    assert item.checked_at is None and item.checked_by_user_id is None


async def test_item_category_and_assignee_are_optional(db_session: AsyncSession) -> None:
    _, _, trip = await _setup(db_session)
    item = _item(trip)
    db_session.add(item)
    await db_session.flush()
    assert item.category is None
    assert item.assignee_user_id is None


async def test_checked_item_roundtrip(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    when = datetime(2027, 6, 1, 9, 30, tzinfo=UTC)
    item = _item(trip, checked_at=when, checked_by_user_id=a.id)
    db_session.add(item)
    await db_session.flush()
    await db_session.refresh(item)
    assert item.checked_at == when
    assert item.checked_by_user_id == a.id


@pytest.mark.parametrize(
    "bad",
    [
        {"title": "x" * 201},
        {"category": "c" * 51},
        {"position": -1},
    ],
)
async def test_item_rejects_invalid_values(
    db_session: AsyncSession, bad: dict[str, object]
) -> None:
    _, _, trip = await _setup(db_session)
    db_session.add(_item(trip, **bad))
    with pytest.raises((IntegrityError, DBAPIError)):
        await db_session.flush()


async def test_checked_by_requires_checked_at(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    db_session.add(_item(trip, checked_by_user_id=a.id))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_assignee_must_be_a_trip_member(db_session: AsyncSession) -> None:
    _, _, trip = await _setup(db_session)
    outsider = await _user(db_session, "x@example.com")
    db_session.add(_item(trip, assignee_user_id=outsider.id))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_checked_at_without_checker_is_allowed(db_session: AsyncSession) -> None:
    _, _, trip = await _setup(db_session)
    item = _item(trip, checked_at=datetime(2027, 6, 1, tzinfo=UTC))
    db_session.add(item)
    await db_session.flush()
    assert item.checked_by_user_id is None


async def test_deleting_checking_user_leaves_item_checked(db_session: AsyncSession) -> None:
    a, b, trip = await _setup(db_session)
    checked_at = datetime(2027, 6, 1, tzinfo=UTC)
    item = _item(trip, checked_at=checked_at, checked_by_user_id=b.id)
    db_session.add(item)
    await db_session.flush()
    await db_session.execute(delete(User).where(User.id == b.id))
    await db_session.refresh(item)
    assert item.checked_at == checked_at
    assert item.checked_by_user_id is None


async def test_assignee_must_be_member_of_the_item_trip(db_session: AsyncSession) -> None:
    a, b, trip = await _setup(db_session)
    other = await _trip(db_session, b)
    # a is a member of `trip` only, so an item of `other` cannot be assigned to a.
    db_session.add(_item(other, assignee_user_id=a.id))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_position_is_unique_per_trip(db_session: AsyncSession) -> None:
    _, _, trip = await _setup(db_session)
    db_session.add(_item(trip, position=0))
    await db_session.flush()
    db_session.add(_item(trip, position=0))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_position_is_unique_per_private_owner(db_session: AsyncSession) -> None:
    a, b, trip = await _setup(db_session)

    def mine(owner: User, position: int) -> ChecklistItem:
        return _item(trip, position=position, assignee_user_id=owner.id, private_user_id=owner.id)

    db_session.add_all([_item(trip, position=0), mine(a, 0), mine(b, 0)])
    await db_session.flush()  # shared, a's and b's private lists each start at 0
    db_session.add(mine(a, 0))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_same_position_is_allowed_in_another_trip(db_session: AsyncSession) -> None:
    a, b, trip = await _setup(db_session)
    other = await _trip(db_session, a, b)
    db_session.add(_item(trip, position=0))
    db_session.add(_item(other, position=0))
    await db_session.flush()


async def test_soft_deleted_item_frees_its_position(db_session: AsyncSession) -> None:
    _, _, trip = await _setup(db_session)
    first = _item(trip, position=0)
    db_session.add(first)
    await db_session.flush()
    first.deleted_at = datetime(2027, 6, 1, tzinfo=UTC)
    await db_session.flush()
    db_session.add(_item(trip, position=0))
    await db_session.flush()


async def test_deleting_trip_deletes_its_items(db_session: AsyncSession) -> None:
    _, _, trip = await _setup(db_session)
    db_session.add(_item(trip))
    await db_session.flush()
    await db_session.execute(delete(Trip).where(Trip.id == trip.id))
    remaining = await db_session.execute(
        select(ChecklistItem.id).where(ChecklistItem.trip_id == trip.id)
    )
    assert remaining.first() is None


async def test_member_with_assigned_item_cannot_be_removed(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    db_session.add(_item(trip, assignee_user_id=a.id))
    await db_session.flush()
    with pytest.raises(IntegrityError):
        await db_session.execute(
            delete(TripMember).where(TripMember.trip_id == trip.id, TripMember.user_id == a.id)
        )


async def test_item_quantity_is_nullable_and_bounded(db_session: AsyncSession) -> None:
    _, _, trip = await _setup(db_session)
    none = _item(trip, position=0)
    low = _item(trip, position=1, quantity=1)
    high = _item(trip, position=2, quantity=999)
    db_session.add_all([none, low, high])
    await db_session.flush()
    assert none.quantity is None and low.quantity == 1 and high.quantity == 999
    for position, bad in ((3, 0), (4, 1000)):
        async with db_session.begin_nested():
            db_session.add(_item(trip, position=position, quantity=bad))
            with pytest.raises(IntegrityError):
                await db_session.flush()


async def test_private_item_roundtrip_for_its_owner(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    item = _item(trip, assignee_user_id=a.id, private_user_id=a.id)
    db_session.add(item)
    await db_session.flush()
    assert item.private_user_id == a.id


async def test_shared_item_has_no_private_owner(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    item = _item(trip, assignee_user_id=a.id)
    db_session.add(item)
    await db_session.flush()
    assert item.private_user_id is None


async def test_private_item_must_be_assigned_to_its_owner(db_session: AsyncSession) -> None:
    a, b, trip = await _setup(db_session)
    db_session.add(_item(trip, position=0, assignee_user_id=b.id, private_user_id=a.id))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_private_item_without_assignee_is_rejected(db_session: AsyncSession) -> None:
    a, _, trip = await _setup(db_session)
    db_session.add(_item(trip, private_user_id=a.id))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_private_owner_must_be_a_member_of_the_trip(db_session: AsyncSession) -> None:
    _, _, trip = await _setup(db_session)
    outsider = await _user(db_session, "x@example.com")
    # The assignee FK would also fail; both point at a non-member.
    db_session.add(_item(trip, assignee_user_id=outsider.id, private_user_id=outsider.id))
    with pytest.raises(IntegrityError):
        await db_session.flush()
