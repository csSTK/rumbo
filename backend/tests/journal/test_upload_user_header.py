"""An upload names its user (`X-Rumbo-User`); a session of another user is refused."""

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.storage import FileStorage
from rumbo.journal.models import JournalPhoto, TripTrack
from tests.journal.conftest import make_image, setup, stored_files
from tests.journal.test_tracks import TURNS, gpx

HEADER = "X-Rumbo-User"


def _file(kind: str) -> tuple[str, bytes, str]:
    if kind == "photos":
        return ("x.jpg", make_image("JPEG"), "image/jpeg")
    return ("t.gpx", gpx(TURNS), "application/gpx+xml")


async def _post(actor, trip, day, kind, user):  # type: ignore[no-untyped-def]
    headers = actor._headers()
    if user is not None:
        headers[HEADER] = user
    return await actor.client.post(
        f"/api/trips/{trip}/days/{day}/{kind}", files={"file": _file(kind)}, headers=headers
    )


@pytest.mark.parametrize("kind", ["photos", "track"])
async def test_refuses_an_upload_queued_for_another_user_and_stores_nothing(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, db_session: AsyncSession, kind: str
) -> None:
    a, t, d = await setup(make_actor, storage)
    r = await _post(a, t, d, kind, "00000000-0000-4000-8000-000000000001")
    assert r.status_code == 409
    assert r.json()["code"] == "upload_user_mismatch"
    assert await db_session.scalar(select(func.count()).select_from(JournalPhoto)) == 0
    assert await db_session.scalar(select(func.count()).select_from(TripTrack)) == 0
    assert stored_files(storage) == []


@pytest.mark.parametrize("kind", ["photos", "track"])
async def test_refuses_a_malformed_user_header(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, kind: str
) -> None:
    a, t, d = await setup(make_actor, storage)
    r = await _post(a, t, d, kind, "not-a-uuid")
    assert r.status_code == 409
    assert r.json()["code"] == "upload_user_mismatch"
    assert stored_files(storage) == []


@pytest.mark.parametrize("kind", ["photos", "track"])
async def test_accepts_the_session_users_id_in_any_case(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, kind: str
) -> None:
    a, t, d = await setup(make_actor, storage)
    uid = (await a.get("/api/auth/me")).json()["id"]
    assert (await _post(a, t, d, kind, uid.upper())).status_code == 201


@pytest.mark.parametrize("kind", ["photos", "track"])
async def test_accepts_an_upload_without_the_header_for_older_clients(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, kind: str
) -> None:
    a, t, d = await setup(make_actor, storage)
    assert (await _post(a, t, d, kind, None)).status_code == 201
