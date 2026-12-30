"""Photos and tracks of a soft-deleted day are not readable or writable."""

import asyncio
import uuid
from collections.abc import AsyncIterator

import pytest
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.auth.models import User
from rumbo.common.storage import FileStorage
from rumbo.journal import photos, tracks
from rumbo.journal.models import JournalPhoto, TripTrack
from rumbo.journal.schemas import PhotoOut, TrackOut
from rumbo.trips import itinerary_service
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day, Trip, TripMember
from tests.journal.conftest import make_image, setup, stored_files, upload
from tests.journal.test_tracks import TURNS, gpx, put


async def test_photos_and_track_of_deleted_day_are_gone_for_readers(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage
) -> None:
    a, t, d = await setup(make_actor, storage)
    pid = (await upload(a, t, d, make_image())).json()["id"]
    assert (await put(a, t, d, gpx(TURNS))).status_code == 201
    assert (await a.delete(f"/api/trips/{t}/days/{d}")).status_code == 204
    assert (await a.get(f"/api/trips/{t}/days/{d}/photos")).status_code == 404
    assert (await a.get(f"/api/trips/{t}/days/{d}/track")).status_code == 404
    assert (await a.get(f"/api/trips/{t}/photos/{pid}/file")).status_code == 404
    assert (await a.get(f"/api/trips/{t}/photos/{pid}/thumb")).status_code == 404
    assert (await a.patch(f"/api/trips/{t}/photos/{pid}", {"caption": "x"})).status_code == 404
    assert (await upload(a, t, d, make_image())).status_code == 404
    assert (await put(a, t, d, gpx(TURNS))).status_code == 404


async def _counts(db_session, day):  # type: ignore[no-untyped-def]
    from sqlalchemy import func, select

    from rumbo.journal.models import JournalPhoto, TripTrack

    db_session.expire_all()
    photos = await db_session.scalar(
        select(func.count()).select_from(JournalPhoto).where(JournalPhoto.day_id == uuid.UUID(day))
    )
    tracks = await db_session.scalar(
        select(func.count()).select_from(TripTrack).where(TripTrack.day_id == uuid.UUID(day))
    )
    return photos, tracks


async def test_day_delete_removes_photo_and_track_rows(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, db_session
) -> None:
    a, t, d = await setup(make_actor, storage)
    other = (await a.post(f"/api/trips/{t}/days", {})).json()["id"]
    for day in (d, other):
        assert (await upload(a, t, day, make_image())).status_code == 201
        assert (await put(a, t, day, gpx(TURNS))).status_code == 201
    assert await _counts(db_session, d) == (1, 1)
    assert (await a.delete(f"/api/trips/{t}/days/{d}")).status_code == 204
    assert await _counts(db_session, d) == (0, 0)
    assert await _counts(db_session, other) == (1, 1)


async def test_stay_delete_with_days_removes_media_keeping_days_keeps_it(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, db_session
) -> None:
    from rumbo.trips.models import Place

    a, t, _d = await setup(make_actor, storage)
    ids = []
    for name in ("Lisboa", "Porto"):
        place = Place(
            name=name,
            location=(-9.14, 38.72),
            country_code="PT",
            timezone="Europe/Lisbon",
            external_ref=f"osm:{uuid.uuid4()}",
        )
        db_session.add(place)
        await db_session.commit()
        stay = (
            await a.post(f"/api/trips/{t}/stays", {"place_id": str(place.id), "nights": 2})
        ).json()
        days = [
            x
            for x in (await a.get(f"/api/trips/{t}/days")).json()
            if x.get("stay_id") == stay["id"]
        ]
        days.sort(key=lambda x: x["position"])
        for day in days:
            assert (await upload(a, t, day["id"], make_image())).status_code == 201
        ids.append((stay["id"], [x["id"] for x in days]))
    (s1, d1), (s2, d2) = ids
    assert (await a.patch(f"/api/trips/{t}/stays/{s1}", {"nights": 1})).status_code == 200
    assert await _counts(db_session, d1[1]) == (0, 0)
    assert await _counts(db_session, d1[0]) == (1, 0)
    assert (await a.delete(f"/api/trips/{t}/stays/{s1}?delete_days=true")).status_code == 204
    assert await _counts(db_session, d1[0]) == (0, 0)
    assert (await a.delete(f"/api/trips/{t}/stays/{s2}")).status_code == 204
    assert await _counts(db_session, d2[0]) == (1, 0)


async def _soft_delete_day(db_session, day: str) -> None:  # type: ignore[no-untyped-def]
    from sqlalchemy import func, update

    from rumbo.trips.models import Day

    await db_session.execute(
        update(Day).where(Day.id == uuid.UUID(day)).values(deleted_at=func.now())
    )
    await db_session.commit()


async def test_photo_upload_refused_when_day_deleted_during_processing(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, db_session, monkeypatch
) -> None:
    from rumbo.journal import photos

    a, t, d = await setup(make_actor, storage)
    real = photos.process_image_bounded

    async def delete_then_process(*args, **kwargs):  # type: ignore[no-untyped-def]
        done = await real(*args, **kwargs)
        await _soft_delete_day(db_session, d)
        return done

    monkeypatch.setattr(photos, "process_image_bounded", delete_then_process)
    r = await upload(a, t, d, make_image())
    assert r.status_code == 404, r.text
    assert await _counts(db_session, d) == (0, 0)
    assert stored_files(storage) == []  # no row, so the quota counts nothing


async def test_track_upload_refused_when_day_deleted_after_the_check(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, db_session, monkeypatch
) -> None:
    from rumbo.journal import tracks

    a, t, d = await setup(make_actor, storage)
    real = tracks.get_day

    async def check_then_delete(*args, **kwargs):  # type: ignore[no-untyped-def]
        day = await real(*args, **kwargs)
        await _soft_delete_day(db_session, d)
        return day

    monkeypatch.setattr(tracks, "get_day", check_then_delete)
    r = await put(a, t, d, gpx(TURNS))
    assert r.status_code == 404, r.text
    assert await _counts(db_session, d) == (0, 0)


# The tests above run in one shared transaction, so a row lock never blocks there. The tests below
# commit real rows and use separate sessions to show that a day delete and an upload serialise on
# the day row lock: the delete started after the upload's lock must wait for its commit.


@pytest.fixture
async def committed_day(
    database_url: str,
) -> AsyncIterator[tuple[async_sessionmaker[AsyncSession], uuid.UUID, uuid.UUID, uuid.UUID]]:
    engine = create_async_engine(database_url, poolclass=NullPool)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    user_id, trip_id, day_id = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
    async with maker() as s:
        s.add(User(id=user_id, email=f"{user_id}@example.com"))
        await s.flush()
        s.add(Trip(id=trip_id, title="T", travel_style="road_trip"))
        await s.flush()
        s.add_all(
            [
                TripMember(trip_id=trip_id, user_id=user_id, role="owner"),
                Day(id=day_id, trip_id=trip_id, position=0),
            ]
        )
        await s.commit()
    try:
        yield maker, user_id, trip_id, day_id
    finally:
        async with maker() as s:
            await s.execute(delete(Trip).where(Trip.id == trip_id))
            await s.execute(delete(User).where(User.id == user_id))
            await s.commit()
        await engine.dispose()


async def _delete_day(maker, user_id, trip_id, day_id) -> None:  # type: ignore[no-untyped-def]
    async with maker() as s:
        trip = await s.get(Trip, trip_id)
        user = await s.get(User, user_id)
        assert trip is not None and user is not None
        await itinerary_service.delete_day(
            s, TripAccess(trip=trip, user=user, role="owner"), None, day_id, commit=False
        )
        await s.commit()


async def _media_counts(maker, day_id) -> tuple[int, int]:  # type: ignore[no-untyped-def]
    async with maker() as s:
        photos = await s.scalar(
            select(func.count()).select_from(JournalPhoto).where(JournalPhoto.day_id == day_id)
        )
        tracks = await s.scalar(
            select(func.count()).select_from(TripTrack).where(TripTrack.day_id == day_id)
        )
    return photos or 0, tracks or 0


async def test_day_delete_waits_for_a_photo_insert_holding_the_day_lock(  # type: ignore[no-untyped-def]
    committed_day,
) -> None:
    maker, user_id, trip_id, day_id = committed_day
    async with maker() as upload:
        # The upload's transaction after lock_live_day and before its commit.
        await photos.lock_live_day(upload, trip_id, day_id)
        upload.add(
            JournalPhoto(
                day_id=day_id,
                uploader_user_id=user_id,
                storage_key=f"k-{uuid.uuid4()}",
                thumb_key=f"t-{uuid.uuid4()}",
                width=1,
                height=1,
                content_type="image/jpeg",
            )
        )
        delete_task = asyncio.create_task(_delete_day(maker, user_id, trip_id, day_id))
        done, _ = await asyncio.wait({delete_task}, timeout=1.5)
        assert not done, "the day delete finished while the upload held the day row lock"
        await upload.commit()
        await asyncio.wait_for(delete_task, timeout=10)
    # The delete ran after the insert committed, so it purged the new photo too.
    assert await _media_counts(maker, day_id) == (0, 0)


async def test_day_delete_waits_for_a_track_upload_holding_the_day_lock(  # type: ignore[no-untyped-def]
    committed_day, monkeypatch
) -> None:
    maker, user_id, trip_id, day_id = committed_day
    real = tracks.lock_live_day
    locked, release = asyncio.Event(), asyncio.Event()

    async def lock_then_hold(*args, **kwargs):  # type: ignore[no-untyped-def]
        await real(*args, **kwargs)
        locked.set()
        await release.wait()

    monkeypatch.setattr(tracks, "lock_live_day", lock_then_hold)

    async def upload_track() -> None:
        async with maker() as s:
            trip = await s.get(Trip, trip_id)
            user = await s.get(User, user_id)
            assert trip is not None and user is not None
            await tracks.save_track(
                s, TripAccess(trip=trip, user=user, role="owner"), day_id, gpx(TURNS)
            )

    upload_task = asyncio.create_task(upload_track())
    try:
        await asyncio.wait_for(locked.wait(), timeout=10)
        delete_task = asyncio.create_task(_delete_day(maker, user_id, trip_id, day_id))
        done, _ = await asyncio.wait({delete_task}, timeout=1.5)
        assert not done, "the day delete finished while the upload held the day row lock"
    finally:
        release.set()
    await asyncio.wait_for(upload_task, timeout=10)
    await asyncio.wait_for(delete_task, timeout=10)
    assert await _media_counts(maker, day_id) == (0, 0)


def _delete_day_right_after_commit(  # type: ignore[no-untyped-def]
    session: AsyncSession, monkeypatch, maker, user_id, trip_id, day_id
) -> None:
    """The delete that waited for the day lock runs as soon as the upload's commit releases it."""
    real = session.commit

    async def commit_then_delete() -> None:
        await real()
        await _delete_day(maker, user_id, trip_id, day_id)

    monkeypatch.setattr(session, "commit", commit_then_delete)


async def _access(s: AsyncSession, user_id: uuid.UUID, trip_id: uuid.UUID) -> TripAccess:
    trip = await s.get(Trip, trip_id)
    user = await s.get(User, user_id)
    assert trip is not None and user is not None
    return TripAccess(trip=trip, user=user, role="owner")


async def test_track_upload_returns_when_day_is_deleted_right_after_its_commit(  # type: ignore[no-untyped-def]
    committed_day, monkeypatch
) -> None:
    maker, user_id, trip_id, day_id = committed_day
    async with maker() as s:
        access = await _access(s, user_id, trip_id)
        _delete_day_right_after_commit(s, monkeypatch, maker, user_id, trip_id, day_id)
        saved = await tracks.save_track(s, access, day_id, gpx(TURNS))
    assert saved.created
    assert TrackOut.from_track(saved.track).point_count == saved.track.point_count
    assert await _media_counts(maker, day_id) == (0, 0)


async def _add_photo(s: AsyncSession, storage: FileStorage, access: TripAccess, day_id: uuid.UUID):  # type: ignore[no-untyped-def]
    return await photos.add_photo(
        s,
        storage,
        access,
        day_id,
        make_image(),
        "image/jpeg",
        max_bytes=10_000_000,
        quota_bytes=10_000_000,
        image_concurrency=1,
    )


async def test_photo_upload_returns_when_day_is_deleted_right_after_its_commit(  # type: ignore[no-untyped-def]
    committed_day, storage: FileStorage, monkeypatch
) -> None:
    maker, user_id, trip_id, day_id = committed_day
    async with maker() as s:
        access = await _access(s, user_id, trip_id)
        _delete_day_right_after_commit(s, monkeypatch, maker, user_id, trip_id, day_id)
        photo = await _add_photo(s, storage, access, day_id)
    assert PhotoOut.model_validate(photo).id == photo.id
    assert await _media_counts(maker, day_id) == (0, 0)


async def test_caption_returns_when_day_is_deleted_right_after_its_commit(  # type: ignore[no-untyped-def]
    committed_day, storage: FileStorage, monkeypatch
) -> None:
    maker, user_id, trip_id, day_id = committed_day
    async with maker() as s:
        access = await _access(s, user_id, trip_id)
        photo_id = (await _add_photo(s, storage, access, day_id)).id
        _delete_day_right_after_commit(s, monkeypatch, maker, user_id, trip_id, day_id)
        photo = await photos.set_caption(s, access, photo_id, "Sunset")
    assert PhotoOut.model_validate(photo).caption == "Sunset"
    assert await _media_counts(maker, day_id) == (0, 0)
