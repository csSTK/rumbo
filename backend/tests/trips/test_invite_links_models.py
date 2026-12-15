import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import delete, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.trips.models import Trip, TripInviteLink, TripMember
from tests.helpers.db import _trip


async def _user(db: AsyncSession, email: str = "a@example.com") -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


def _link(trip: Trip, **kwargs: object) -> TripInviteLink:
    values: dict[str, object] = {
        "trip_id": trip.id,
        "role": "editor",
        "token_hash": uuid.uuid4().hex + uuid.uuid4().hex,
        "expires_at": datetime.now(UTC) + timedelta(days=7),
        "max_uses": 5,
    }
    values.update(kwargs)
    return TripInviteLink(**values)


async def _add(db: AsyncSession, link: TripInviteLink) -> TripInviteLink:
    db.add(link)
    await db.flush()
    return link


async def test_link_defaults(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    link = await _add(db_session, _link(trip))
    await db_session.refresh(link)
    assert link.use_count == 0
    assert link.revoked_at is None
    assert link.created_by_user_id is None
    assert link.created_at is not None


@pytest.mark.parametrize("role", ["owner", "admin"])
async def test_link_rejects_other_roles(db_session: AsyncSession, role: str) -> None:
    trip = await _trip(db_session)
    with pytest.raises(IntegrityError):
        await _add(db_session, _link(trip, role=role))


@pytest.mark.parametrize("max_uses", [0, 101, -1])
async def test_link_rejects_max_uses_out_of_range(db_session: AsyncSession, max_uses: int) -> None:
    trip = await _trip(db_session)
    with pytest.raises(IntegrityError):
        await _add(db_session, _link(trip, max_uses=max_uses))


@pytest.mark.parametrize("max_uses", [1, 100])
async def test_link_accepts_max_uses_bounds(db_session: AsyncSession, max_uses: int) -> None:
    trip = await _trip(db_session)
    await _add(db_session, _link(trip, max_uses=max_uses))


async def test_link_rejects_use_count_above_max_uses(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    with pytest.raises(IntegrityError):
        await _add(db_session, _link(trip, max_uses=2, use_count=3))


async def test_link_accepts_use_count_equal_to_max_uses(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    await _add(db_session, _link(trip, max_uses=2, use_count=2))


async def test_link_rejects_negative_use_count(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    with pytest.raises(IntegrityError):
        await _add(db_session, _link(trip, use_count=-1))


async def test_link_token_hash_is_unique(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    await _add(db_session, _link(trip, role="editor", token_hash="a" * 64))
    with pytest.raises(IntegrityError):
        await _add(db_session, _link(trip, role="viewer", token_hash="a" * 64))


async def test_second_active_link_for_same_trip_and_role_is_rejected(
    db_session: AsyncSession,
) -> None:
    trip = await _trip(db_session)
    await _add(db_session, _link(trip, role="editor"))
    with pytest.raises(IntegrityError):
        await _add(db_session, _link(trip, role="editor"))


async def test_one_active_link_per_role_and_per_trip(db_session: AsyncSession) -> None:
    trip, other = await _trip(db_session), await _trip(db_session)
    await _add(db_session, _link(trip, role="editor"))
    await _add(db_session, _link(trip, role="viewer"))
    await _add(db_session, _link(other, role="editor"))


async def test_revoked_link_does_not_block_a_new_one(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    await _add(db_session, _link(trip, revoked_at=datetime.now(UTC)))
    await _add(db_session, _link(trip, revoked_at=datetime.now(UTC)))
    await _add(db_session, _link(trip))


async def test_deleting_trip_deletes_its_links(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    link = await _add(db_session, _link(trip))
    await db_session.execute(delete(Trip).where(Trip.id == trip.id))
    db_session.expunge_all()
    assert await db_session.get(TripInviteLink, link.id) is None


async def test_deleting_creator_keeps_link_with_null_creator(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    user = await _user(db_session)
    link = await _add(db_session, _link(trip, created_by_user_id=user.id))
    await db_session.execute(delete(User).where(User.id == user.id))
    db_session.expunge_all()
    kept = await db_session.get(TripInviteLink, link.id)
    assert kept is not None and kept.created_by_user_id is None


async def test_member_joined_via_link_defaults_to_null(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    user = await _user(db_session)
    db_session.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    await db_session.flush()
    member = (await db_session.execute(select(TripMember))).scalar_one()
    assert member.joined_via_link_id is None


async def test_deleting_link_keeps_membership_and_nulls_reference(
    db_session: AsyncSession,
) -> None:
    trip = await _trip(db_session)
    user = await _user(db_session)
    link = await _add(db_session, _link(trip))
    db_session.add(
        TripMember(trip_id=trip.id, user_id=user.id, role="editor", joined_via_link_id=link.id)
    )
    await db_session.flush()
    await db_session.execute(delete(TripInviteLink).where(TripInviteLink.id == link.id))
    db_session.expire_all()
    member = (await db_session.execute(select(TripMember))).scalar_one()
    assert member.role == "editor" and member.joined_via_link_id is None


async def test_member_requires_existing_link(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    user = await _user(db_session)
    db_session.add(
        TripMember(trip_id=trip.id, user_id=user.id, role="editor", joined_via_link_id=uuid.uuid4())
    )
    with pytest.raises(IntegrityError):
        await db_session.flush()
