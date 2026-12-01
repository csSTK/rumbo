"""Storage quota counts journal photos (rumbo-d9v.2)."""

from rumbo.common.storage import FileStorage
from rumbo.config import Settings
from tests.documents.test_api import upload as upload_document
from tests.journal.conftest import make_image, setup, upload


async def test_photo_over_quota_is_413_with_code(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, settings: Settings
) -> None:
    a, t, d = await setup(make_actor, storage)
    data = make_image("JPEG", (1600, 1200), noisy=True)
    settings.user_storage_quota_mb = 0.0001
    r = await upload(a, t, d, data)
    assert r.status_code == 413
    assert r.json()["code"] == "storage_quota_exceeded"
    assert (await a.get(f"/api/trips/{t}/days/{d}/photos")).json() == []


async def test_stored_photo_bytes_count_against_document_uploads(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, settings: Settings
) -> None:
    a, t, d = await setup(make_actor, storage)
    data = make_image("JPEG", (1600, 1200), noisy=True)
    ok = await upload(a, t, d, data)
    assert ok.status_code == 201
    settings.user_storage_quota_mb = 0.01  # ~10 KB: far below the stored photo plus thumbnail
    r = await upload_document(a, content=b"%PDF-1.7\n" + b"0" * 100)
    assert r.status_code == 413 and r.json()["code"] == "storage_quota_exceeded"
