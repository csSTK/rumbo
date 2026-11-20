import uuid

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking
from rumbo.common.storage import FileStorage
from tests.bookings.conftest import (
    JPEG,
    PDF,
    PNG,
    new_booking,
    new_id,
    new_trip,
    stored_files,
    with_storage,
)
from tests.helpers.bookings import invite, setup, upload


async def test_upload_download_roundtrip_pdf(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    r = await upload(a, t, b["id"], PDF, "application/pdf", "../../etc/passwd.pdf")
    assert r.status_code == 200, r.text
    assert r.json()["has_attachment"] is True and r.json()["version"] == 2
    assert "attachment_key" not in r.json()
    d = await a.get(f"/api/trips/{t}/bookings/{b['id']}/attachment")
    assert d.status_code == 200 and d.content == PDF
    assert d.headers["content-type"] == "application/pdf"
    assert d.headers["x-content-type-options"] == "nosniff"
    assert d.headers["content-security-policy"] == "sandbox"
    assert "private" in d.headers["cache-control"]
    assert d.headers["content-disposition"].startswith("attachment")
    assert "passwd" not in d.headers["content-disposition"]


async def test_images_are_served_inline_and_jpg_alias_works(
    make_actor, storage: FileStorage
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    assert (await upload(a, t, b["id"], PNG, "image/png")).status_code == 200
    d = await a.get(f"/api/trips/{t}/bookings/{b['id']}/attachment")
    assert d.headers["content-type"] == "image/png"
    assert d.headers["content-disposition"].startswith("inline")
    assert (await upload(a, t, b["id"], JPEG, "image/jpg")).status_code == 200
    d = await a.get(f"/api/trips/{t}/bookings/{b['id']}/attachment")
    assert d.headers["content-type"] == "image/jpeg" and d.content == JPEG


async def test_content_type_comes_from_bytes_not_declaration(
    make_actor, storage: FileStorage
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    r = await upload(a, t, b["id"], b"<html><script>1</script></html>", "application/pdf")
    assert r.status_code == 415
    r = await upload(a, t, b["id"], PDF, "text/html")
    assert r.status_code == 415
    got = (await a.get(f"/api/trips/{t}/bookings/{b['id']}")).json()
    assert got["has_attachment"] is False and got["version"] == 1


async def test_too_large_is_413(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage, max_bytes=1000)
    r = await upload(a, t, b["id"], b"%PDF-" + b"x" * 2000, "application/pdf")
    assert r.status_code == 413
    assert stored_files(storage) == []


async def test_attachment_is_encrypted_at_rest(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    secret = PDF + b"PNR-SECRET-123"
    assert (await upload(a, t, b["id"], secret, "application/pdf")).status_code == 200
    files = stored_files(storage)
    assert len(files) == 1
    on_disk = files[0].read_bytes()
    assert on_disk != secret and b"PNR-SECRET-123" not in on_disk and b"%PDF" not in on_disk
    d = await a.get(f"/api/trips/{t}/bookings/{b['id']}/attachment")
    assert d.content == secret


async def test_blob_is_bound_to_its_booking(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    b2 = await new_booking(a, t)
    await upload(a, t, b["id"], PDF, "application/pdf")
    await upload(a, t, b2["id"], PNG, "image/png")
    f1, f2 = stored_files(storage)
    f1.write_bytes(f2.read_bytes())  # swap one blob over the other
    codes = {
        (await a.get(f"/api/trips/{t}/bookings/{x['id']}/attachment")).status_code for x in (b, b2)
    }
    assert 200 in codes and 500 in codes  # the swapped blob fails authentication


async def test_missing_file_part_is_422(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    r = await a.client.post(
        f"/api/trips/{t}/bookings/{b['id']}/attachment",
        data={"other": "x"},
        headers=a._headers(),
    )
    assert r.status_code == 422


async def test_replace_deletes_previous_file(
    make_actor, storage: FileStorage, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    await upload(a, t, b["id"], PDF, "application/pdf")
    first = (
        await db_session.get(Booking, uuid.UUID(b["id"]), populate_existing=True)
    ).attachment_key  # type: ignore[union-attr]
    r = await upload(a, t, b["id"], PNG, "image/png")
    assert r.status_code == 200
    second = (
        await db_session.get(Booking, uuid.UUID(b["id"]), populate_existing=True)
    ).attachment_key  # type: ignore[union-attr]
    assert first and second and first != second
    names = {p.name for p in stored_files(storage)}
    assert first not in names and second in names


async def test_db_failure_deletes_new_file(make_actor, storage: FileStorage, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    await upload(a, t, b["id"], PDF, "application/pdf")
    before = {p.name for p in stored_files(storage)}

    from sqlalchemy.ext.asyncio import AsyncSession as S

    async def boom(self):  # type: ignore[no-untyped-def]
        raise RuntimeError("db down")

    monkeypatch.setattr(S, "commit", boom)
    try:
        r = await upload(a, t, b["id"], PNG, "image/png")
    except RuntimeError:
        r = None
    monkeypatch.undo()
    assert r is None or r.status_code == 500
    assert {p.name for p in stored_files(storage)} == before


async def test_delete_attachment(
    make_actor, storage: FileStorage, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    url = f"/api/trips/{t}/bookings/{b['id']}/attachment"
    assert (await a.delete(url)).status_code == 404  # none yet
    assert (await a.get(url)).status_code == 404
    await upload(a, t, b["id"], PDF, "application/pdf")
    key = (await db_session.get(Booking, uuid.UUID(b["id"]), populate_existing=True)).attachment_key  # type: ignore[union-attr]
    assert (await a.delete(url)).status_code == 204
    assert key not in {p.name for p in stored_files(storage)}
    assert (await a.get(url)).status_code == 404
    assert (await a.get(f"/api/trips/{t}/bookings/{b['id']}")).json()["has_attachment"] is False


async def test_missing_file_in_storage_is_404(
    make_actor, storage: FileStorage, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    await upload(a, t, b["id"], PDF, "application/pdf")
    row = await db_session.get(Booking, uuid.UUID(b["id"]), populate_existing=True)
    await storage.delete(row.attachment_key)  # type: ignore[union-attr,arg-type]
    assert (await a.get(f"/api/trips/{t}/bookings/{b['id']}/attachment")).status_code == 404
    row.attachment_key = "../../etc/passwd"  # type: ignore[union-attr]
    await db_session.flush()
    assert (await a.get(f"/api/trips/{t}/bookings/{b['id']}/attachment")).status_code == 404


async def test_attachment_roles_and_foreign_trip(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("o@example.com")
    viewer = await make_actor("v@example.com")
    stranger = await make_actor("x@example.com")
    for x in (owner, viewer, stranger):
        with_storage(x, storage)
    t = await new_trip(owner)
    own = await new_trip(stranger)
    await invite(owner, t, "v@example.com", "viewer")
    b = await new_booking(owner, t)
    assert (await upload(owner, t, b["id"], PDF, "application/pdf")).status_code == 200
    url = f"/api/trips/{t}/bookings/{b['id']}/attachment"
    assert (await viewer.get(url)).status_code == 200
    assert (await upload(viewer, t, b["id"], PDF, "application/pdf")).status_code == 403
    assert (await viewer.delete(url)).status_code == 403
    assert (await stranger.get(url)).status_code == 404
    assert (await upload(stranger, t, b["id"], PDF, "application/pdf")).status_code == 404
    assert (await stranger.delete(url)).status_code == 404
    other_url = f"/api/trips/{own}/bookings/{b['id']}/attachment"
    assert (await stranger.get(other_url)).status_code == 404
    assert (await upload(stranger, own, b["id"], PDF, "application/pdf")).status_code == 404
    assert (await owner.get(url)).content == PDF


async def test_chunked_oversized_upload_is_413_and_stores_nothing(
    make_actor, storage: FileStorage
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage, max_bytes=10 * 1024 * 1024)
    boundary = "xxBOUNDARY"
    chunks = 40
    sent = 0

    async def body():  # type: ignore[no-untyped-def]
        nonlocal sent
        yield (
            f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n'
            "Content-Type: application/pdf\r\n\r\n%PDF-"
        ).encode()
        for _ in range(chunks):  # 40 MB, no Content-Length (generator body)
            sent += 1
            yield b"x" * (1024 * 1024)
        yield f"\r\n--{boundary}--\r\n".encode()

    r = await a.client.post(
        f"/api/trips/{t}/bookings/{b['id']}/attachment",
        content=body(),
        headers={**a._headers(), "Content-Type": f"multipart/form-data; boundary={boundary}"},
    )
    assert r.status_code == 413
    assert sent <= 12  # the server stopped reading at the cap instead of spooling it all
    assert stored_files(storage) == []


async def test_missing_or_deleted_booking_is_404_without_reading_body(
    make_actor, storage: FileStorage
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    r = await upload(a, t, new_id(), PDF, "application/pdf")
    assert r.status_code == 404
    # A garbage (non-multipart) body to a missing booking is still 404, not a 422 body error.
    r = await a.client.post(
        f"/api/trips/{t}/bookings/{new_id()}/attachment",
        content=b"garbage",
        headers={**a._headers(), "Content-Type": "text/plain"},
    )
    assert r.status_code == 404


async def test_soft_deleted_booking_attachment_routes_are_404(
    make_actor, storage: FileStorage
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    assert (await upload(a, t, b["id"], PDF, "application/pdf")).status_code == 200
    assert (await a.delete(f"/api/trips/{t}/bookings/{b['id']}")).status_code == 204
    url = f"/api/trips/{t}/bookings/{b['id']}/attachment"
    assert (await a.get(url)).status_code == 404
    assert (await upload(a, t, b["id"], PDF, "application/pdf")).status_code == 404
    assert (await a.delete(url)).status_code == 404


async def test_garbage_body_does_not_leak_past_authorization(
    make_actor, storage: FileStorage
) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("o@example.com")
    viewer = await make_actor("v@example.com")
    stranger = await make_actor("x@example.com")
    for x in (owner, viewer, stranger):
        with_storage(x, storage)
    t = await new_trip(owner)
    await invite(owner, t, "v@example.com", "viewer")
    b = await new_booking(owner, t)
    url = f"/api/trips/{t}/bookings/{b['id']}/attachment"
    for actor, expected in ((viewer, 403), (stranger, 404)):
        for ctype, content in (("text/plain", b"garbage"), ("multipart/form-data", b"junk")):
            r = await actor.client.post(
                url, content=content, headers={**actor._headers(), "Content-Type": ctype}
            )
            assert r.status_code == expected
    r = await owner.client.post(
        url, content=b"junk", headers={**owner._headers(), "Content-Type": "multipart/form-data"}
    )
    assert r.status_code == 422


async def test_attachment_version_changes_only_with_the_attachment(
    make_actor, storage: FileStorage
) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage)
    assert b["attachment_version"] == 0
    up = (await upload(a, t, b["id"], PDF, "application/pdf")).json()
    assert up["attachment_version"] == 1
    r = await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"provider": "New"})
    assert r.status_code == 200, r.text
    assert r.json()["version"] > up["version"] and r.json()["attachment_version"] == 1
    again = (await upload(a, t, b["id"], PNG, "image/png")).json()
    assert again["attachment_version"] == 2
    assert (await a.delete(f"/api/trips/{t}/bookings/{b['id']}/attachment")).status_code == 204
    got = (await a.get(f"/api/trips/{t}/bookings/{b['id']}")).json()
    assert got["has_attachment"] is False and got["attachment_version"] == 3
