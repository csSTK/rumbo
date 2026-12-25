"""Spooled multipart files are closed on every exit path of the inbox file upload
(rumbo-11y.227): 413 while streaming, 413 for a file over the limit, 422 for a bad trip_id, a
missing file or an invalid multipart body, and success."""

from collections.abc import AsyncIterator
from pathlib import Path
from typing import Any

import pytest
from starlette.datastructures import UploadFile

from rumbo.common.storage import FileStorage
from tests.bookings.extraction_helpers import FakeGeocoder
from tests.helpers.bookings import FILES_URL, fixture_bytes, wire_import

ICS = fixture_bytes("two_events.ics")
BOUNDARY = "xbound"
CTYPE = f"multipart/form-data; boundary={BOUNDARY}"


class _Recorder(UploadFile):
    """An UploadFile that remembers every instance the multipart parser created."""

    created: list[UploadFile] = []  # noqa: RUF012

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.created.append(self)


@pytest.fixture
def created(monkeypatch: pytest.MonkeyPatch) -> list[UploadFile]:
    _Recorder.created = []
    monkeypatch.setattr("starlette.formparsers.UploadFile", _Recorder)
    return _Recorder.created


@pytest.fixture
def inbound(tmp_path: Path) -> FileStorage:
    return FileStorage(tmp_path / "inbound")


async def make(make_actor, db_session, storage, inbound, **settings):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    wire_import(a, db_session, storage, inbound, FakeGeocoder(), **settings)
    return a


def file_part(data: bytes, name: str = "a.ics") -> bytes:
    return (
        (
            f'--{BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="{name}"\r\n'
            "Content-Type: text/calendar\r\n\r\n"
        ).encode()
        + data
        + b"\r\n"
    )


def field_part(name: str, value: str) -> bytes:
    return (
        f'--{BOUNDARY}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n{value}\r\n'
    ).encode()


END = f"--{BOUNDARY}--\r\n".encode()


async def post(a, body: bytes, *, chunked: bool = False):  # type: ignore[no-untyped-def]
    headers = {**a._headers(), "content-type": CTYPE}  # noqa: SLF001
    if not chunked:
        return await a.client.post(FILES_URL, content=body, headers=headers)

    async def stream() -> AsyncIterator[bytes]:  # no Content-Length: the cap trips mid-stream
        for i in range(0, len(body), 500):
            yield body[i : i + 500]

    return await a.client.post(FILES_URL, content=stream(), headers=headers)


def assert_all_closed(created: list[UploadFile], expected: int = 1) -> None:
    assert len(created) == expected
    assert all(f.file.closed for f in created)


async def test_closes_files_after_413_while_streaming(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, created, monkeypatch
) -> None:
    monkeypatch.setattr("rumbo.common.uploads._MULTIPART_SLACK", 1000)
    a = await make(make_actor, db_session, storage, inbound, document_max_bytes=100)
    r = await post(a, file_part(b"x" * 5000) + END, chunked=True)
    assert r.status_code == 413
    assert_all_closed(created)


async def test_closes_files_after_413_for_file_over_the_limit(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, created
) -> None:
    a = await make(make_actor, db_session, storage, inbound, document_max_bytes=100)
    r = await post(a, file_part(b"x" * 300) + END)
    assert r.status_code == 413
    assert_all_closed(created)


async def test_closes_files_after_422_for_bad_trip_id_after_the_file(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, created
) -> None:
    a = await make(make_actor, db_session, storage, inbound)
    r = await post(a, file_part(ICS) + field_part("trip_id", "not-a-uuid") + END)
    assert r.status_code == 422
    assert_all_closed(created)


async def test_closes_files_after_422_for_missing_file(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, created
) -> None:
    a = await make(make_actor, db_session, storage, inbound)
    r = await post(a, field_part("trip_id", "x") + END)
    assert r.status_code == 422
    assert_all_closed(created, expected=0)


async def test_closes_files_after_422_for_invalid_multipart(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, created
) -> None:
    a = await make(make_actor, db_session, storage, inbound)
    # a second file part exceeds max_files=1 after the first spooled file exists
    r = await post(a, file_part(ICS) + file_part(ICS, "b.ics") + END)
    assert r.status_code == 422
    assert_all_closed(created)


async def test_closes_files_after_success(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, created
) -> None:
    a = await make(make_actor, db_session, storage, inbound)
    r = await post(a, file_part(ICS) + END)
    assert r.status_code == 201, r.text
    assert_all_closed(created)


async def test_ics_draft_returns_its_iana_zone(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await make(make_actor, db_session, storage, inbound)
    ics = (
        b"BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//t//EN\r\nBEGIN:VEVENT\r\nUID:1@x\r\n"
        b"DTSTART;TZID=Asia/Bangkok:20261105T150000\r\nDTEND;TZID=Asia/Bangkok:20261106T110000\r\n"
        b"SUMMARY:Hotel Siam\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
    )
    r = await post(a, file_part(ics, "stay.ics") + END)
    assert r.status_code == 201, r.text
    assert r.json()["drafts"][0]["timezone"] == "Asia/Bangkok"
