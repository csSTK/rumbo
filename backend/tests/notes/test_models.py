import pytest
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.notes.models import PrivateNote
from rumbo.trips.models import Day, Trip, TripMember


async def _setup(db: AsyncSession):  # type: ignore[no-untyped-def]
    user = User(email="a@example.com")
    trip = Trip(title="Portugal", travel_style="road_trip")
    db.add_all([user, trip])
    await db.flush()
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    day = Day(trip_id=trip.id, position=0)
    db.add(day)
    await db.flush()
    return user, trip, day


async def test_note_roundtrip_with_sync_defaults(db_session: AsyncSession) -> None:
    user, trip, _ = await _setup(db_session)
    note = PrivateNote(trip_id=trip.id, author_user_id=user.id, text="hi")
    db_session.add(note)
    await db_session.commit()
    await db_session.refresh(note)
    assert note.version == 1 and note.deleted_at is None
    assert note.day_id is None and note.stop_id is None


async def test_rejects_day_and_stop_target_together(db_session: AsyncSession) -> None:
    user, trip, day = await _setup(db_session)
    import uuid

    db_session.add(
        PrivateNote(
            trip_id=trip.id, author_user_id=user.id, day_id=day.id, stop_id=uuid.uuid4(), text="x"
        )
    )
    with pytest.raises(IntegrityError):
        await db_session.flush()


@pytest.mark.parametrize("target", ["trip", "day"])
async def test_unique_live_note_per_author_and_target(
    db_session: AsyncSession, target: str
) -> None:
    user, trip, day = await _setup(db_session)
    kwargs = {"day_id": day.id} if target == "day" else {}
    db_session.add(PrivateNote(trip_id=trip.id, author_user_id=user.id, text="1", **kwargs))
    await db_session.flush()
    db_session.add(PrivateNote(trip_id=trip.id, author_user_id=user.id, text="2", **kwargs))
    with pytest.raises(IntegrityError):
        await db_session.flush()
