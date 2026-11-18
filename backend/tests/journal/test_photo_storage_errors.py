import logging

import pytest

from rumbo.common.storage import FileStorage
from rumbo.journal.router import get_storage
from tests.helpers.storage import FailingStorage
from tests.journal.conftest import make_image, setup, upload


async def uploaded_photo(make_actor, storage: FileStorage):  # type: ignore[no-untyped-def]
    a, t, d = await setup(make_actor, storage)
    r = await upload(a, t, d, make_image("JPEG", (800, 600)))
    assert r.status_code == 201, r.text
    return a, t, r.json()["id"]


async def test_failed_photo_read_is_503_storage_unavailable(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, tmp_path
) -> None:
    a, t, p = await uploaded_photo(make_actor, storage)
    a.app.dependency_overrides[get_storage] = lambda: FailingStorage(tmp_path)  # type: ignore[attr-defined]
    r = await a.get(f"/api/trips/{t}/photos/{p}/file")
    assert r.status_code == 503, r.text
    assert r.json()["code"] == "storage_unavailable"
    assert "Input/output error" not in r.text


async def test_failed_thumb_read_is_503_storage_unavailable(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, tmp_path
) -> None:
    a, t, p = await uploaded_photo(make_actor, storage)
    a.app.dependency_overrides[get_storage] = lambda: FailingStorage(tmp_path)  # type: ignore[attr-defined]
    r = await a.get(f"/api/trips/{t}/photos/{p}/thumb")
    assert r.status_code == 503, r.text
    assert r.json()["code"] == "storage_unavailable"
    assert "Input/output error" not in r.text


async def test_failed_photo_read_is_logged_without_leaking_to_client(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, tmp_path, caplog: pytest.LogCaptureFixture
) -> None:
    a, t, p = await uploaded_photo(make_actor, storage)
    a.app.dependency_overrides[get_storage] = lambda: FailingStorage(tmp_path)  # type: ignore[attr-defined]
    with caplog.at_level(logging.WARNING, logger="rumbo.journal.photos"):
        r = await a.get(f"/api/trips/{t}/photos/{p}/file")
    assert r.status_code == 503
    assert "Input/output error" not in r.text
    records = [x for x in caplog.records if x.name == "rumbo.journal.photos"]
    assert any("photo blob read failed" in x.getMessage() for x in records), caplog.text
    assert any("Input/output error" in x.getMessage() for x in records), caplog.text


async def test_missing_photo_blob_is_still_404(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, p = await uploaded_photo(make_actor, storage)
    for blob in storage._root.rglob("*"):  # noqa: SLF001
        if blob.is_file():
            blob.unlink()
    r = await a.get(f"/api/trips/{t}/photos/{p}/file")
    assert r.status_code == 404, r.text
