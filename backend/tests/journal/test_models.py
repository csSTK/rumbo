import uuid
from datetime import UTC, datetime

import pytest
from sqlalchemy import delete, select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.journal.models import JournalEntry, JournalPhoto, TripTrack
from rumbo.trips.models import Day, Trip, TripMember


async def _user(db: AsyncSession, email: str) -> User:
    user = User(email=email)
    db.add(user)
    await db.flush()
    return user


async def _day(db: AsyncSession, user: User) -> Day:
    trip = Trip(title="Portugal", travel_style="road_trip")
    db.add(trip)
    await db.flush()
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    day = Day(trip_id=trip.id, position=0)
    db.add(day)
    await db.flush()
    return day


def _entry(day: Day, **kwargs: object) -> JournalEntry:
    values: dict[str, object] = {"day_id": day.id, "text": "Sunrise at the coast"}
    return JournalEntry(**(values | kwargs))


def _photo(day: Day, **kwargs: object) -> JournalPhoto:
    values: dict[str, object] = {
        "day_id": day.id,
        "storage_key": f"journal/{uuid.uuid4()}.bin",
        "thumb_key": f"journal/{uuid.uuid4()}-thumb.bin",
        "width": 4032,
        "height": 3024,
        "content_type": "image/jpeg",
    }
    return JournalPhoto(**(values | kwargs))


def _track(day: Day, **kwargs: object) -> TripTrack:
    values: dict[str, object] = {
        "day_id": day.id,
        "geometry": [(-9.14, 38.71), (-9.15, 38.72), (-9.16, 38.73)],
        "point_count": 3,
        "source": "gpx",
    }
    return TripTrack(**(values | kwargs))


async def test_entry_roundtrip_with_sync_defaults(db_session: AsyncSession) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    entry_id = uuid.uuid4()
    entry = _entry(day, id=entry_id, author_user_id=user.id)
    db_session.add(entry)
    await db_session.flush()
    await db_session.refresh(entry)
    assert entry.id == entry_id
    assert entry.version == 1 and entry.deleted_at is None
    assert entry.text == "Sunrise at the coast"
    assert entry.author_user_id == user.id
    assert entry.created_at is not None and entry.updated_at is not None


async def test_entry_version_bumps_on_update(db_session: AsyncSession) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    entry = _entry(day)
    db_session.add(entry)
    await db_session.flush()
    entry.text = "Edited"
    await db_session.flush()
    assert entry.version == 2


async def test_entry_text_is_required(db_session: AsyncSession) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    db_session.add(_entry(day, text=None))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_deleting_day_deletes_its_entries_photos_and_track(
    db_session: AsyncSession,
) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    db_session.add_all([_entry(day), _photo(day), _track(day)])
    await db_session.flush()
    await db_session.execute(delete(Day).where(Day.id == day.id))
    for model, column in (
        (JournalEntry, JournalEntry.day_id),
        (JournalPhoto, JournalPhoto.day_id),
        (TripTrack, TripTrack.day_id),
    ):
        remaining = await db_session.execute(select(model.id).where(column == day.id))
        assert remaining.first() is None, model.__name__


async def test_deleting_author_keeps_entry_without_author(db_session: AsyncSession) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    entry = _entry(day, author_user_id=user.id)
    db_session.add(entry)
    await db_session.flush()
    await db_session.execute(delete(User).where(User.id == user.id))
    await db_session.refresh(entry)
    assert entry.author_user_id is None
    assert entry.text == "Sunrise at the coast"


async def test_deleting_uploader_keeps_photo_without_uploader(db_session: AsyncSession) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    photo = _photo(day, uploader_user_id=user.id)
    db_session.add(photo)
    await db_session.flush()
    await db_session.execute(delete(User).where(User.id == user.id))
    await db_session.refresh(photo)
    assert photo.uploader_user_id is None


async def test_photo_roundtrip(db_session: AsyncSession) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    taken = datetime(2027, 6, 1, 9, 30, tzinfo=UTC)
    photo = _photo(
        day,
        uploader_user_id=user.id,
        taken_at=taken,
        caption="Belem tower",
        content_type="image/webp",
    )
    db_session.add(photo)
    await db_session.flush()
    await db_session.refresh(photo)
    assert photo.taken_at == taken
    assert photo.caption == "Belem tower"
    assert photo.content_type == "image/webp"
    assert photo.width == 4032 and photo.height == 3024


async def test_photo_optional_fields_default_to_none(db_session: AsyncSession) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    photo = _photo(day)
    db_session.add(photo)
    await db_session.flush()
    assert photo.uploader_user_id is None
    assert photo.taken_at is None
    assert photo.caption is None


@pytest.mark.parametrize(
    "bad",
    [
        {"content_type": "image/gif"},
        {"content_type": "application/pdf"},
        {"width": 0},
        {"height": -1},
        {"storage_key": None},
        {"thumb_key": None},
    ],
)
async def test_photo_rejects_invalid_values(
    db_session: AsyncSession, bad: dict[str, object]
) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    db_session.add(_photo(day, **bad))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_photo_storage_key_is_unique(db_session: AsyncSession) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    db_session.add(_photo(day, storage_key="journal/same.bin", thumb_key="journal/t1.bin"))
    await db_session.flush()
    db_session.add(_photo(day, storage_key="journal/same.bin", thumb_key="journal/t2.bin"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_track_geometry_is_a_linestring_in_4326(db_session: AsyncSession) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    track = _track(day)
    db_session.add(track)
    await db_session.flush()
    await db_session.refresh(track)
    assert track.geometry == [(-9.14, 38.71), (-9.15, 38.72), (-9.16, 38.73)]
    assert track.point_count == 3
    assert track.source == "gpx"

    row = await db_session.execute(
        text(
            "SELECT UPPER(type), srid FROM geography_columns "
            "WHERE f_table_name = 'trip_tracks' AND f_geography_column = 'geometry'"
        )
    )
    assert tuple(row.one()) == ("LINESTRING", 4326)


async def test_track_allows_one_per_day(db_session: AsyncSession) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    db_session.add(_track(day))
    await db_session.flush()
    db_session.add(_track(day))
    with pytest.raises(IntegrityError):
        await db_session.flush()


@pytest.mark.parametrize(
    "bad",
    [
        {"source": "kml"},
        {"point_count": 1},
    ],
)
async def test_track_rejects_invalid_values(
    db_session: AsyncSession, bad: dict[str, object]
) -> None:
    user = await _user(db_session, "a@example.com")
    day = await _day(db_session, user)
    db_session.add(_track(day, **bad))
    with pytest.raises(IntegrityError):
        await db_session.flush()
