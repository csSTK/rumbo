"""Photos and tracks of a soft-deleted day are not readable or writable."""

import uuid

from rumbo.common.storage import FileStorage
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
