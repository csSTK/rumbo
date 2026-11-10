import uuid

import pytest

from rumbo.config import Settings

PDF = b"%PDF-1.7\n%secret passport number X1234567\n"
PNG = b"\x89PNG\r\n\x1a\n" + b"\x00" * 20
JPEG = b"\xff\xd8\xff\xe0" + b"\x00" * 20
HEIC = b"\x00\x00\x00\x18ftypheic" + b"\x00" * 20
URL = "/api/documents"


async def upload(actor, content=PDF, filename="p.pdf", ctype="application/pdf", **fields):  # type: ignore[no-untyped-def]
    data = {"kind": "passport", "title": "My passport", **fields}
    return await actor.client.post(
        URL, data=data, files={"file": (filename, content, ctype)}, headers=actor._headers()
    )


async def test_requires_session(client) -> None:  # type: ignore[no-untyped-def]
    assert (await client.get(URL)).status_code == 401


async def test_upload_download_round_trip(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await upload(a, expires_on="2030-05-01")
    assert r.status_code == 201, r.text
    doc = r.json()
    assert doc["title"] == "My passport"
    assert doc["kind"] == "passport"
    assert doc["content_type"] == "application/pdf"
    assert doc["size"] == len(PDF)
    assert doc["expires_on"] == "2030-05-01"
    assert "storage_key" not in doc
    d = await a.get(f"{URL}/{doc['id']}/file")
    assert d.status_code == 200
    assert d.content == PDF
    assert d.headers["content-type"] == "application/pdf"
    assert "no-store" in d.headers["cache-control"]
    listed = (await a.get(URL)).json()
    assert [x["id"] for x in listed] == [doc["id"]]


@pytest.mark.parametrize(
    ("content", "ctype"),
    [(PNG, "image/png"), (JPEG, "image/jpeg"), (HEIC, "image/heic")],
)
async def test_accepts_image_types(make_actor, content, ctype) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await upload(a, content=content, filename="x", ctype="application/octet-stream")
    assert r.status_code == 201, r.text
    assert r.json()["content_type"] == ctype


async def test_rejects_wrong_type_even_with_pdf_header_claim(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await upload(
        a, content=b"<html><script>1</script>", filename="x.pdf", ctype="application/pdf"
    )
    assert r.status_code == 415
    assert (await a.get(URL)).json() == []


async def test_rejects_oversize(make_actor, settings: Settings) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    r = await upload(a, content=PDF + b"0" * settings.document_max_bytes)
    assert r.status_code == 413
    assert (await a.get(URL)).json() == []


async def test_rejects_unknown_kind_and_empty_title(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    assert (await upload(a, kind="nope")).status_code == 422
    assert (await upload(a, title="  ")).status_code == 422


async def test_other_user_gets_404(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    doc = (await upload(a)).json()
    assert (await b.get(URL)).json() == []
    assert (await b.get(f"{URL}/{doc['id']}")).status_code == 404
    assert (await b.get(f"{URL}/{doc['id']}/file")).status_code == 404
    assert (await b.patch(f"{URL}/{doc['id']}", {"title": "x"})).status_code == 404
    assert (await b.delete(f"{URL}/{doc['id']}")).status_code == 404
    assert (await a.get(f"{URL}/{doc['id']}/file")).content == PDF


async def test_unknown_id_404(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    assert (await a.get(f"{URL}/{uuid.uuid4()}")).status_code == 404


async def test_file_on_disk_is_not_plaintext(make_actor, settings: Settings) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    await upload(a)
    files = [p for p in settings.storage_dir.rglob("*") if p.is_file()]
    assert len(files) == 1
    raw = files[0].read_bytes()
    assert b"passport" not in raw
    assert b"%PDF" not in raw


async def test_ciphertext_is_bound_to_owner_and_key(
    make_actor, settings: Settings, db_session
) -> None:  # type: ignore[no-untyped-def]
    from sqlalchemy import select

    from rumbo.documents.models import Document

    a = await make_actor("a@example.com")
    doc = (await upload(a)).json()
    other = (await upload(a, title="second")).json()
    rows = {str(d.id): d for d in (await db_session.execute(select(Document))).scalars()}

    # Copy the other document's blob over this one on disk: it must no longer decrypt.
    def path(key: str):  # type: ignore[no-untyped-def]
        return settings.storage_dir / key[:2] / key

    path(rows[doc["id"]].storage_key).write_bytes(path(rows[other["id"]].storage_key).read_bytes())
    r = await a.get(f"{URL}/{doc['id']}/file")
    assert r.status_code == 500
    assert "passport" not in r.text
    assert (await a.get(f"{URL}/{other['id']}/file")).content == PDF


async def test_delete_removes_row_and_file(make_actor, settings: Settings) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    doc = (await upload(a)).json()
    assert (await a.delete(f"{URL}/{doc['id']}")).status_code == 204
    assert (await a.get(f"{URL}/{doc['id']}")).status_code == 404
    assert [p for p in settings.storage_dir.rglob("*") if p.is_file()] == []


async def test_update_metadata(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    doc = (await upload(a)).json()
    r = await a.patch(
        f"{URL}/{doc['id']}", {"title": "Renamed", "kind": "visa", "expires_on": "2031-01-02"}
    )
    assert r.status_code == 200
    assert r.json()["title"] == "Renamed"
    assert r.json()["kind"] == "visa"
    assert r.json()["expires_on"] == "2031-01-02"
    r = await a.patch(f"{URL}/{doc['id']}", {"expires_on": None})
    assert r.json()["expires_on"] is None
    assert r.json()["title"] == "Renamed"


async def _trip(actor, title="T"):  # type: ignore[no-untyped-def]
    r = await actor.post("/api/trips", {"title": title, "travel_style": "road_trip"})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def test_link_to_own_trip_and_filter(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    trip = await _trip(a)
    linked = (await upload(a, trip_id=trip)).json()
    await upload(a, title="unlinked")
    assert linked["trip_id"] == trip
    ids = [d["id"] for d in (await a.get(f"{URL}?trip_id={trip}")).json()]
    assert ids == [linked["id"]]
    assert len((await a.get(URL)).json()) == 2


async def test_cannot_link_foreign_or_deleted_trip(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    foreign = await _trip(b)
    assert (await upload(a, trip_id=foreign)).status_code == 404
    mine = await _trip(a)
    doc = (await upload(a)).json()
    assert (await a.patch(f"{URL}/{doc['id']}", {"trip_id": foreign})).status_code == 404
    assert (await a.delete(f"/api/trips/{mine}")).status_code == 204
    assert (await upload(a, trip_id=mine)).status_code == 404
    assert (await a.patch(f"{URL}/{doc['id']}", {"trip_id": mine})).status_code == 404


async def test_collaborator_can_link_but_trip_does_not_share_document(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    trip = await _trip(a)
    r = await a.invite(trip, "b@example.com", "viewer")
    assert r.status_code in (200, 201), r.text
    doc = (await upload(a, trip_id=trip)).json()
    assert (await b.get(f"{URL}/{doc['id']}")).status_code == 404
    assert (await b.get(f"{URL}/{doc['id']}/file")).status_code == 404
    assert (await b.get(f"{URL}?trip_id={trip}")).json() == []
    assert (await upload(b, trip_id=trip)).status_code == 201


async def test_changing_expiry_resets_reminders_sent(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    from rumbo.documents.models import Document

    a = await make_actor("a@example.com")
    doc = (await upload(a, expires_on="2030-05-01")).json()
    row = await db_session.get(Document, uuid.UUID(doc["id"]))
    assert row is not None
    row.reminders_sent = [90, 30]
    await db_session.flush()
    await a.patch(f"{URL}/{doc['id']}", {"title": "Same expiry"})
    assert row.reminders_sent == [90, 30]
    await a.patch(f"{URL}/{doc['id']}", {"expires_on": "2035-05-01"})
    assert row.reminders_sent == []


OVERHEAD = 64 * 1024


async def test_declared_content_length_over_limit_is_rejected_before_handler(  # type: ignore[no-untyped-def]
    make_actor, settings: Settings, monkeypatch
) -> None:
    called = []

    async def boom(*args, **kwargs):  # type: ignore[no-untyped-def]
        called.append(1)

    monkeypatch.setattr("rumbo.documents.service.create_document", boom)
    monkeypatch.setattr("rumbo.documents.router._read_limited", boom)
    a = await make_actor("a@example.com")
    big = PDF + b"0" * (settings.document_max_bytes + OVERHEAD)
    r = await upload(a, content=big)
    assert r.status_code == 413
    assert called == []
    assert not settings.storage_dir.exists() or not list(settings.storage_dir.rglob("*.*"))


async def test_chunked_body_over_cap_is_aborted_with_413(make_actor, settings: Settings) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    boundary = "xBOUNDARYx"
    head = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="kind"\r\n\r\npassport\r\n'
        f'--{boundary}\r\nContent-Disposition: form-data; name="title"\r\n\r\nT\r\n'
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.pdf"\r\n'
        "Content-Type: application/pdf\r\n\r\n"
    ).encode() + PDF
    chunk = b"0" * 16384
    total_chunks = 100  # ~1.6 MB, far over limit + overhead
    sent = 0

    async def body():  # type: ignore[no-untyped-def]
        nonlocal sent
        yield head
        for _ in range(total_chunks):
            sent += 1
            yield chunk
        yield f"\r\n--{boundary}--\r\n".encode()

    headers = {**a._headers(), "Content-Type": f"multipart/form-data; boundary={boundary}"}
    r = await a.client.post(URL, content=body(), headers=headers)
    assert r.status_code == 413
    assert sent < total_chunks  # the app stopped reading
    assert (await a.get(URL)).json() == []


def _multipart_headers(boundary: str, **extra: str) -> dict[str, str]:
    return {"Content-Type": f"multipart/form-data; boundary={boundary}", **extra}


async def test_unauthenticated_upload_is_rejected_without_reading_the_body(client) -> None:  # type: ignore[no-untyped-def]
    sent = 0

    async def body():  # type: ignore[no-untyped-def]
        nonlocal sent
        for _ in range(100):
            sent += 1
            yield b"0" * 16384

    r = await client.post(URL, content=body(), headers=_multipart_headers("xBx"))
    assert r.status_code == 401
    assert sent <= 1  # nothing was spooled


async def test_missing_csrf_upload_is_rejected_without_reading_the_body(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    sent = 0

    async def body():  # type: ignore[no-untyped-def]
        nonlocal sent
        for _ in range(100):
            sent += 1
            yield b"0" * 16384

    r = await a.client.post(URL, content=body(), headers=_multipart_headers("xBx"))
    assert r.status_code == 403
    assert sent <= 1


async def test_non_ascii_digit_content_length_over_asgi_is_400(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    cookies = "; ".join(f"{k}={v}" for k, v in a.client.cookies.items())
    # Raw header bytes: Arabic-indic digits, which httpx itself cannot send.
    headers = [
        (b"host", b"test"),
        (b"cookie", cookies.encode()),
        (b"x-csrf-token", a._headers()["X-CSRF-Token"].encode()),
        (b"content-type", b"multipart/form-data; boundary=xBx"),
        (b"content-length", "\u0661\u0662\u0663".encode()),
    ]
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": "POST",
        "scheme": "http",
        "path": URL,
        "raw_path": URL.encode(),
        "query_string": b"",
        "root_path": "",
        "headers": headers,
        "client": ("127.0.0.1", 1),
        "server": ("test", 80),
    }
    sent: list[dict] = []

    async def receive():  # type: ignore[no-untyped-def]
        return {"type": "http.request", "body": b"x", "more_body": False}

    async def send(message):  # type: ignore[no-untyped-def]
        sent.append(message)

    await a.app(scope, receive, send)  # type: ignore[operator]
    start = next(m for m in sent if m["type"] == "http.response.start")
    assert start["status"] == 400


def _part(boundary: str, name: str, value: bytes, filename: str | None = None) -> bytes:
    disp = f'form-data; name="{name}"' + (f'; filename="{filename}"' if filename else "")
    ctype = b"Content-Type: application/pdf\r\n" if filename else b""
    return (
        f"--{boundary}\r\nContent-Disposition: {disp}\r\n".encode()
        + ctype
        + b"\r\n"
        + value
        + b"\r\n"
    )


async def _raw_upload(a, parts: list[bytes], boundary="xBx", content_type=None):  # type: ignore[no-untyped-def]
    body = b"".join(parts) + f"--{boundary}--\r\n".encode()
    ct = content_type or f"multipart/form-data; boundary={boundary}"
    return await a.client.post(URL, content=body, headers={**a._headers(), "Content-Type": ct})


def _base(b: str = "xBx") -> list[bytes]:
    return [_part(b, "kind", b"passport"), _part(b, "title", b"T")]


async def test_second_file_part_is_422(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    parts = [*_base(), _part("xBx", "file", PDF, "a.pdf"), _part("xBx", "file", PDF, "b.pdf")]
    assert (await _raw_upload(a, parts)).status_code == 422


async def test_more_than_five_fields_is_422(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    parts = [*_base(), *[_part("xBx", f"x{i}", b"1") for i in range(5)]]
    parts.append(_part("xBx", "file", PDF, "a.pdf"))
    assert (await _raw_upload(a, parts)).status_code == 422


async def test_huge_non_file_field_hits_the_body_cap(make_actor, settings: Settings) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    big = b"a" * (1024 * 1024 + 10)
    parts = [_part("xBx", "kind", b"passport"), _part("xBx", "title", big)]
    parts.append(_part("xBx", "file", PDF, "a.pdf"))
    r = await _raw_upload(a, parts)
    # The total body cap (limit + 64 KiB) fires before the parser's 1 MiB part limit.
    assert r.status_code == 413


async def test_wrong_content_type_and_missing_boundary_are_422(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    parts = [*_base(), _part("xBx", "file", PDF, "a.pdf")]
    r = await _raw_upload(a, parts, content_type="application/json")
    assert r.status_code == 422
    r = await _raw_upload(a, parts, content_type="multipart/form-data")
    assert r.status_code == 422
