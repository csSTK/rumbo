"""Per-user upload rate limit and storage quota (rumbo-d9v.2), booking attachment side."""

from rumbo.common.storage import FileStorage
from rumbo.config import Settings
from tests.bookings.conftest import PDF, new_booking, new_trip, with_storage
from tests.documents.test_api import URL as DOCUMENTS_URL
from tests.documents.test_api import upload as upload_document
from tests.helpers.bookings import setup, upload

BIG = b"%PDF-1.4\n" + b"x" * 1500


def _quota(settings: Settings, nbytes: int = 2000) -> None:
    settings.user_storage_quota_mb = nbytes / (1024 * 1024)


async def test_attachment_upload_is_rate_limited_per_user(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, settings: Settings
) -> None:
    settings.upload_rate_limit = 2
    a, t, b = await setup(make_actor, storage)
    codes = [(await upload(a, t, b["id"], PDF, "application/pdf")).status_code for _ in range(3)]
    assert codes == [200, 200, 429]


async def test_attachment_over_quota_is_413_with_code(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, settings: Settings
) -> None:
    _quota(settings)
    a, t, b = await setup(make_actor, storage)
    other = await new_booking(a, t)
    assert (await upload(a, t, b["id"], BIG, "application/pdf")).status_code == 200
    r = await upload(a, t, other["id"], BIG, "application/pdf")
    assert r.status_code == 413
    assert r.json()["code"] == "storage_quota_exceeded"
    got = (await a.get(f"/api/trips/{t}/bookings/{other['id']}")).json()
    assert got["has_attachment"] is False


async def test_replacing_an_attachment_counts_only_the_new_file(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, settings: Settings
) -> None:
    _quota(settings)
    a, t, b = await setup(make_actor, storage)
    assert (await upload(a, t, b["id"], BIG, "application/pdf")).status_code == 200
    assert (await upload(a, t, b["id"], BIG, "application/pdf")).status_code == 200
    # clearing releases the bytes
    assert (await a.delete(f"/api/trips/{t}/bookings/{b['id']}/attachment")).status_code == 204
    other = await new_booking(a, t)
    assert (await upload(a, t, other["id"], BIG, "application/pdf")).status_code == 200


async def test_quota_counts_documents_and_attachments_together(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, settings: Settings
) -> None:
    _quota(settings)
    a, t, b = await setup(make_actor, storage)
    assert (await upload(a, t, b["id"], BIG, "application/pdf")).status_code == 200
    r = await upload_document(a, content=BIG)
    assert r.status_code == 413 and r.json()["code"] == "storage_quota_exceeded"
    assert (await a.get(DOCUMENTS_URL)).json() == []


async def test_editors_attachment_counts_for_the_uploader_not_the_owner(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, settings: Settings
) -> None:
    _quota(settings)
    owner = await make_actor("a@example.com")
    with_storage(owner, storage)
    t = await new_trip(owner)
    b = await new_booking(owner, t)
    assert (await owner.invite(t, "e@example.com", "editor")).status_code == 201
    editor = await make_actor("e@example.com")
    with_storage(editor, storage)
    assert (await upload(editor, t, b["id"], BIG, "application/pdf")).status_code == 200
    # the owner's own quota is untouched
    assert (await upload_document(owner, content=BIG)).status_code == 201
    assert (await upload_document(editor, content=BIG)).status_code == 413
