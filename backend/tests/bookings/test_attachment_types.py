"""Attachment types beyond PDF/PNG/JPEG: WebP, Wallet pass (.pkpass) and calendar (.ics)."""

import io
import zipfile
from pathlib import Path

import pytest

from rumbo.bookings.service import sniff
from rumbo.common.storage import FileStorage
from rumbo.config import Settings
from tests.bookings.conftest import new_booking
from tests.helpers.bookings import setup, upload

FIXTURES = Path(__file__).parent / "fixtures"
WEBP = b"RIFF\x24\x00\x00\x00WEBPVP8 " + b"x" * 100
PKPASS = (FIXTURES / "boarding.pkpass").read_bytes()
ICS = (
    b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nSUMMARY:x\r\nEND:VEVENT\r\n"
    b"END:VCALENDAR\r\n"
)
PASS_TYPE = "application/vnd.apple.pkpass"  # noqa: S105


def _zip(entries: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for name, body in entries.items():
            z.writestr(name, body)
    return buf.getvalue()


@pytest.mark.parametrize(
    ("data", "ctype", "disposition", "ext"),
    [
        (WEBP, "image/webp", "inline", "webp"),
        (PKPASS, PASS_TYPE, "attachment", "pkpass"),
        (ICS, "text/calendar", "attachment", "ics"),
        (b"\xef\xbb\xbf \r\n" + ICS, "text/calendar", "attachment", "ics"),
    ],
)
async def test_new_types_upload_and_download_with_media_type_and_disposition(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, data, ctype, disposition, ext
) -> None:
    a, t, b = await setup(make_actor, storage)
    r = await upload(a, t, b["id"], data, ctype, "whatever.bin")
    assert r.status_code == 200, r.text
    d = await a.get(f"/api/trips/{t}/bookings/{b['id']}/attachment")
    assert d.status_code == 200 and d.content == data
    assert d.headers["content-type"].split(";")[0] == ctype
    assert d.headers["content-disposition"].startswith(disposition)
    assert d.headers["content-disposition"].endswith(f'.{ext}"')
    assert d.headers["x-content-type-options"] == "nosniff"
    assert d.headers["content-security-policy"] == "sandbox"


@pytest.mark.parametrize(
    ("data", "ctype"),
    [
        (_zip({"readme.txt": b"hi"}), PASS_TYPE),
        (_zip({"sub/pass.json": b"{}"}), PASS_TYPE),
        (_zip({"word/document.xml": b"<x/>", "[Content_Types].xml": b"<x/>"}), "application/zip"),
        (b"MZ\x90\x00" + b"x" * 100, "application/pdf"),
        (b"just a text file\n", "text/calendar"),
        (b"RIFF\x24\x00\x00\x00WAVEfmt ", "image/webp"),
    ],
)
async def test_rejects_look_alikes_with_415(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, data, ctype
) -> None:
    a, t, b = await setup(make_actor, storage)
    r = await upload(a, t, b["id"], data, ctype, "ticket.pdf")
    assert r.status_code == 415
    got = (await a.get(f"/api/trips/{t}/bookings/{b['id']}")).json()
    assert got["has_attachment"] is False


async def test_declared_type_must_match_the_content_for_new_types(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage
) -> None:
    a, t, b = await setup(make_actor, storage)
    assert (await upload(a, t, b["id"], ICS, "application/pdf", "x.pdf")).status_code == 415
    assert (await upload(a, t, b["id"], PKPASS, "text/calendar")).status_code == 415


def test_sniff_ignores_names_and_recognises_every_type() -> None:
    assert sniff(WEBP) == "image/webp"
    assert sniff(PKPASS) == PASS_TYPE
    assert sniff(ICS) == "text/calendar"
    assert sniff(_zip({"a": b"b"})) is None


async def test_new_types_respect_size_limit(make_actor, storage: FileStorage) -> None:  # type: ignore[no-untyped-def]
    a, t, b = await setup(make_actor, storage, max_bytes=100)
    r = await upload(a, t, b["id"], PKPASS, PASS_TYPE)
    assert r.status_code == 413


async def test_new_types_count_against_the_quota(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, settings: Settings
) -> None:
    settings.user_storage_quota_mb = (len(WEBP) + 10) / (1024 * 1024)
    a, t, b = await setup(make_actor, storage)
    other = await new_booking(a, t)
    assert (await upload(a, t, b["id"], WEBP, "image/webp")).status_code == 200
    r = await upload(a, t, other["id"], WEBP, "image/webp")
    assert r.status_code == 413 and r.json()["code"] == "storage_quota_exceeded"


async def test_new_types_are_rate_limited(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, settings: Settings
) -> None:
    settings.upload_rate_limit = 1
    a, t, b = await setup(make_actor, storage)
    assert (await upload(a, t, b["id"], ICS, "text/calendar")).status_code == 200
    assert (await upload(a, t, b["id"], ICS, "text/calendar")).status_code == 429


@pytest.mark.parametrize(
    ("data", "ctype", "expected"),
    [
        (PKPASS, "application/octet-stream", PASS_TYPE),
        (PKPASS, "", PASS_TYPE),
        (ICS, "application/octet-stream", "text/calendar"),
        (WEBP, "", "image/webp"),
    ],
)
async def test_empty_or_generic_declared_type_uses_the_sniffed_type(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage, data, ctype, expected
) -> None:
    a, t, b = await setup(make_actor, storage)
    r = await upload(a, t, b["id"], data, ctype, "ticket.bin")
    assert r.status_code == 200, r.text
    d = await a.get(f"/api/trips/{t}/bookings/{b['id']}/attachment")
    assert d.status_code == 200 and d.content == data
    assert d.headers["content-type"].split(";")[0] == expected


async def test_generic_declared_type_still_needs_a_recognised_content(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage
) -> None:
    a, t, b = await setup(make_actor, storage)
    r = await upload(a, t, b["id"], b"just text\n", "application/octet-stream")
    assert r.status_code == 415


async def test_png_declared_as_pdf_is_still_refused(  # type: ignore[no-untyped-def]
    make_actor, storage: FileStorage
) -> None:
    a, t, b = await setup(make_actor, storage)
    png = b"\x89PNG\r\n\x1a\n" + b"x" * 50
    assert (await upload(a, t, b["id"], png, "application/pdf", "x.pdf")).status_code == 415
