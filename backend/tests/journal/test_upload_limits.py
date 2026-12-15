"""The 1 MiB multipart part cap and the published upload body of the photo and track routes."""

from typing import Any

import pytest
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.storage import FileStorage
from rumbo.config import get_settings
from rumbo.journal.models import JournalPhoto, TripTrack
from rumbo.journal.router import _UPLOAD_BODY
from tests.journal.conftest import make_image, setup, stored_files
from tests.journal.test_tracks import TURNS, gpx

PART_CAP = 1024 * 1024
PHOTO_PATH = "/api/trips/{trip_id}/days/{day_id}/photos"
TRACK_PATH = "/api/trips/{trip_id}/days/{day_id}/track"
ROUTES = [
    pytest.param("photos", PHOTO_PATH, id="photos"),
    pytest.param("track", TRACK_PATH, id="track"),
]


def _file(kind: str) -> tuple[str, bytes, str]:
    if kind == "photos":
        return ("x.jpg", make_image("JPEG"), "image/jpeg")
    return ("t.gpx", gpx(TURNS), "application/gpx+xml")


async def _post(actor, trip, day, kind: str, **kwargs: Any):  # type: ignore[no-untyped-def]
    return await actor.client.post(
        f"/api/trips/{trip}/days/{day}/{kind}", headers=actor._headers(), **kwargs
    )


def _raise_file_caps(actor) -> None:  # type: ignore[no-untyped-def]
    base = actor.app.dependency_overrides[get_settings]()
    big = base.model_copy(
        update={"photo_max_bytes": 3 * 1024 * 1024, "gpx_max_bytes": 3 * 1024 * 1024}
    )
    actor.app.dependency_overrides[get_settings] = lambda: big


@pytest.mark.parametrize("kind", ["photos", "track"])
async def test_oversized_non_file_part_is_422_and_stores_nothing(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, db_session: AsyncSession, kind: str
) -> None:
    # Starlette caps every non-file multipart part at 1 MiB, however high the file limit is.
    a, t, d = await setup(make_actor, storage)
    _raise_file_caps(a)
    r = await _post(
        a, t, d, kind, data={"caption": "x" * (PART_CAP + 1)}, files={"file": _file(kind)}
    )
    assert r.status_code == 422
    assert r.json() == {"code": "validation_error", "message": "Invalid multipart form"}
    assert await db_session.scalar(select(func.count()).select_from(JournalPhoto)) == 0
    assert await db_session.scalar(select(func.count()).select_from(TripTrack)) == 0
    assert stored_files(storage) == []


@pytest.mark.parametrize("kind", ["photos", "track"])
async def test_non_file_part_up_to_one_mib_reaches_the_upload(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, kind: str
) -> None:
    a, t, d = await setup(make_actor, storage)
    _raise_file_caps(a)
    r = await _post(a, t, d, kind, data={"caption": "x" * 1024}, files={"file": _file(kind)})
    assert r.status_code == 201, r.text


@pytest.mark.parametrize(("kind", "path"), ROUTES)
async def test_published_body_is_the_one_on_the_route(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, kind: str, path: str
) -> None:
    a, _, _ = await setup(make_actor, storage)
    assert a.app.openapi()["paths"][path]["post"]["requestBody"] == _UPLOAD_BODY["requestBody"]


@pytest.mark.parametrize(("kind", "path"), ROUTES)
async def test_published_fields_are_the_fields_the_route_validates(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, kind: str, path: str
) -> None:
    a, t, d = await setup(make_actor, storage)
    schema = a.app.openapi()["paths"][path]["post"]["requestBody"]["content"][
        "multipart/form-data"
    ]["schema"]
    assert schema["required"]

    def parts(skip: str | None = None) -> dict[str, Any]:
        # `_pad` keeps the body multipart when every published field is skipped.
        published = {
            name: _file(kind) if prop.get("format") == "binary" else (None, "x")
            for name, prop in schema["properties"].items()
            if name != skip
        }
        return {**published, "_pad": (None, "x")}

    # A body built from exactly the published fields is accepted ...
    assert (await _post(a, t, d, kind, files=parts())).status_code != 422
    # ... and the route demands every field it publishes as required.
    for name in schema["required"]:
        r = await _post(a, t, d, kind, files=parts(skip=name))
        assert r.status_code == 422
        assert r.json()["message"] == f"{name}: field required"
