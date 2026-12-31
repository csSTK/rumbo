"""File import API (rumbo-3br.6): POST /api/inbox/files, confirm with attachments, cleanup.

Detection is by content only; .pkpass/.ics need no AI key, PDFs and images do. The LLM is a
scripted fake. The stored import file is encrypted, each confirmed booking gets its own copy as
attachment and the import file is deleted once every draft is handled.
"""

import asyncio
import errno
import logging
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from sqlalchemy import delete, func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool
from starlette.formparsers import MultiPartParser

from rumbo.auth.models import User
from rumbo.bookings import extraction, inbox_service
from rumbo.bookings.models import Booking, InboundEmail
from rumbo.common.storage import FileStorage, StorageError
from rumbo.documents import quota
from rumbo.trips.models import Trip
from tests.bookings.conftest import new_trip, stored_files
from tests.bookings.extraction_helpers import FakeGeocoder, answer, hotel
from tests.helpers.ai import save_key
from tests.helpers.bookings import (
    BASE,
    FILES_URL,
    NOW,
    PDF,
    body,
    confirm_url,
    fixture_bytes,
    image_bytes,
    invite,
    make_email,
    upload_file,
    user_of,
    wire_import,
)
from tests.helpers.llm import DraftClient
from tests.helpers.storage import FailingStorage

ICS = fixture_bytes("two_events.ics")
PKPASS = fixture_bytes("train.pkpass")


@pytest.fixture
def inbound(tmp_path: Path) -> FileStorage:
    return FileStorage(tmp_path / "inbound")


@pytest.fixture
def llm(monkeypatch: pytest.MonkeyPatch) -> DraftClient:
    client = DraftClient()
    monkeypatch.setattr("rumbo.ai_settings.factory.build_client", lambda provider, **kw: client)
    return client


async def actor(make_actor, db_session, storage, inbound, email="a@example.com", **settings):  # type: ignore[no-untyped-def]
    a = await make_actor(email)
    wire_import(a, db_session, storage, inbound, FakeGeocoder(), **settings)
    return a


async def rows(db) -> list[InboundEmail]:  # type: ignore[no-untyped-def]
    return list((await db.scalars(select(InboundEmail))).all())


# --- validation -----------------------------------------------------------------------------


async def test_requires_session(client) -> None:  # type: ignore[no-untyped-def]
    r = await client.post(FILES_URL, files={"file": ("a.ics", ICS, "text/calendar")})
    assert r.status_code == 401


async def test_rejects_missing_csrf(make_actor, db_session, storage, inbound) -> None:  # type: ignore[no-untyped-def]
    a = await actor(make_actor, db_session, storage, inbound)
    r = await a.client.post(FILES_URL, files={"file": ("a.ics", ICS, "text/calendar")})
    assert r.status_code == 403
    assert await rows(db_session) == []


async def test_missing_file_is_422(make_actor, db_session, storage, inbound) -> None:  # type: ignore[no-untyped-def]
    a = await actor(make_actor, db_session, storage, inbound)
    r = await a.client.post(FILES_URL, data={"trip_id": ""}, headers=a._headers())
    assert r.status_code == 422
    r = await a.client.post(FILES_URL, json={}, headers=a._headers())
    assert r.status_code == 422


async def test_oversized_file_is_413_and_stores_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound, document_max_bytes=100)
    r = await upload_file(a, ICS + b"x" * 200, "a.ics")
    assert r.status_code == 413
    assert await rows(db_session) == [] and stored_files(inbound) == []


@pytest.mark.parametrize(
    "data",
    [b"MZ\x90\x00" + b"\x00" * 200, fixture_bytes("train.pkpass")[:4] + b"not a pass", b"hello"],
    ids=["exe", "zip-not-a-pass", "text"],
)
async def test_other_content_is_415_whatever_the_name_says(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, data
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    r = await upload_file(a, data, "ticket.pdf", "application/pdf")
    assert r.status_code == 415
    assert r.json()["code"] == "unsupported_file_type"
    assert "PDF, JPEG, PNG, WebP, .pkpass or .ics" in r.json()["message"]
    assert await rows(db_session) == [] and stored_files(inbound) == []


async def test_pdf_over_the_reader_limit_is_413_and_stores_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, fake_factory
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    await save_key(a)
    big = PDF + b"\x00" * (5 * 1024 * 1024)
    r = await upload_file(a, big, "big.pdf", "application/pdf")
    assert r.status_code == 413
    assert r.json()["code"] == "pdf_too_large"
    assert await rows(db_session) == [] and stored_files(inbound) == []
    assert await quota.storage_used(db_session, (await user_of(db_session, a)).id) == 0


async def test_detects_by_content_not_name_or_content_type(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    r = await upload_file(a, ICS, "notes.exe", "application/pdf")
    assert r.status_code == 201, r.text
    assert r.json()["status"] == "needs_review"


# --- .pkpass / .ics -------------------------------------------------------------------------


async def test_ics_without_ai_key_returns_drafts(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    r = await upload_file(a, ICS, "trip.ics", "text/calendar")
    assert r.status_code == 201, r.text
    out = r.json()
    assert (out["kind"], out["file_name"], out["status"]) == ("file", "trip.ics", "needs_review")
    assert out["subject"] == "trip.ics" and out["sender"] == "" and out["raw_available"] is True
    assert len(out["drafts"]) == 2
    assert "raw_object_key" not in out
    (blob,) = stored_files(inbound)
    assert ICS not in blob.read_bytes()  # sealed


async def test_pkpass_without_ai_key_returns_drafts(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    r = await upload_file(a, PKPASS, "ticket.pkpass")
    assert r.status_code == 201, r.text
    assert r.json()["status"] == "needs_review" and len(r.json()["drafts"]) == 1


async def test_unreadable_ics_is_a_failed_row(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    r = await upload_file(a, b"BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n", "x.ics")
    assert r.status_code == 201, r.text
    assert (r.json()["status"], r.json()["error"]) == ("failed", "file_unreadable")
    assert r.json()["drafts"] == []


async def test_storage_failure_logs_only_the_exception_type(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, tmp_path, caplog
) -> None:
    a = await actor(make_actor, db_session, storage, FailingStorage(tmp_path / "failing"))
    with caplog.at_level(logging.WARNING, logger="rumbo.bookings.inbox_service"):
        r = await upload_file(a, ICS, "x.ics")
    assert r.status_code == 503, r.text
    assert r.json()["code"] == "storage_unavailable"
    messages = [x.getMessage() for x in caplog.records if "blob write failed" in x.getMessage()]
    assert messages == ["import file blob write failed: StorageError"]


async def test_storage_failure_log_names_the_errno_of_the_cause(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, tmp_path, caplog
) -> None:
    class FullDisk(FailingStorage):
        async def put_with(self, make_blob):  # type: ignore[no-untyped-def]
            cause = OSError(errno.ENOSPC, "No space left on device", "/secret/path/blob")
            raise StorageError("could not store blob: No space left on device") from cause

    a = await actor(make_actor, db_session, storage, FullDisk(tmp_path / "full"))
    with caplog.at_level(logging.WARNING, logger="rumbo.bookings.inbox_service"):
        r = await upload_file(a, ICS, "x.ics")
    assert r.status_code == 503, r.text
    messages = [x.getMessage() for x in caplog.records if "blob write failed" in x.getMessage()]
    assert messages == ["import file blob write failed: StorageError (ENOSPC)"]


# --- PDF / images ---------------------------------------------------------------------------


async def test_pdf_without_ai_key_is_403_and_stores_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    r = await upload_file(a, PDF, "t.pdf")
    assert r.status_code == 403
    assert r.json()["code"] == "AI_KEY_REQUIRED"
    assert await rows(db_session) == [] and stored_files(inbound) == []


async def test_image_without_ai_key_is_403(make_actor, db_session, storage, inbound) -> None:  # type: ignore[no-untyped-def]
    a = await actor(make_actor, db_session, storage, inbound)
    assert (await upload_file(a, image_bytes("PNG"), "s.png")).status_code == 403
    assert await rows(db_session) == []


async def test_daily_limit_is_429_and_stores_nothing(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, fake_factory
) -> None:
    a = await actor(make_actor, db_session, storage, inbound, ai_daily_limit_extractions=0)
    await save_key(a)
    r = await upload_file(a, PDF, "t.pdf")
    assert r.status_code == 429
    assert r.json()["code"] == "AI_DAILY_LIMIT"
    assert await rows(db_session) == [] and stored_files(inbound) == []


async def test_pdf_is_pending_with_inflight_window_then_extracted(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, llm
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    await save_key(a)
    trip = await new_trip(a)
    llm.script = [answer(hotel())]
    r = await upload_file(a, PDF, "booking.pdf", "application/pdf", trip_id=trip)
    assert r.status_code == 202, r.text
    assert (r.json()["status"], r.json()["kind"]) == ("pending", "file")
    # the background run (same process here) has finished by now: one document went to the LLM
    (request,) = llm.requests
    assert request.tools == []
    got = (await a.get(f"{BASE}/{r.json()['id']}")).json()
    assert got["status"] == "needs_review"
    assert got["drafts"][0]["provider"] == "Hotel Sol"
    assert got["drafts"][0]["trip_id"] == trip  # the chosen trip is preselected


async def test_pending_row_is_held_back_from_the_job(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, llm, monkeypatch
) -> None:
    ran: list[Any] = []

    async def record(*args: Any) -> str:
        ran.append(args)
        return "skipped"

    monkeypatch.setattr("rumbo.bookings.inbox_router.extraction.extract_file", record)
    a = await actor(make_actor, db_session, storage, inbound)
    await save_key(a)
    r = await upload_file(a, PDF, "t.pdf")
    assert r.status_code == 202
    (row,) = await rows(db_session)
    assert row.status == "pending"
    assert row.next_attempt_at is not None
    # longer than the inline run's hard timeout, so the job never overlaps a live run, but short
    # enough that a lost run is recovered soon
    assert (
        extraction.FILE_RUN_TIMEOUT < row.next_attempt_at - row.received_at <= timedelta(minutes=10)
    )
    assert row.extracted is None and (row.file_size, row.kind) == (len(PDF), "file")
    assert len(ran) == 1 and ran[0][4] == row.id


# --- rate limit ------------------------------------------------------------------------------


async def test_rate_limit_is_per_user(make_actor, db_session, storage, inbound) -> None:  # type: ignore[no-untyped-def]
    a = await actor(make_actor, db_session, storage, inbound, upload_rate_limit=2)
    b = await actor(make_actor, db_session, storage, inbound, "b@example.com", upload_rate_limit=2)
    assert (await upload_file(a, ICS, "1.ics")).status_code == 201
    assert (await upload_file(a, ICS + b"\r\n", "2.ics")).status_code == 201
    r = await upload_file(a, ICS, "3.ics")
    assert r.status_code == 429 and r.json()["code"] == "rate_limited"
    assert (await upload_file(b, ICS, "1.ics")).status_code == 201


# --- trip choice -----------------------------------------------------------------------------


async def test_foreign_or_viewer_trip_is_404(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    owner = await make_actor("o@example.com")
    trip = await new_trip(owner)
    viewer = await actor(make_actor, db_session, storage, inbound, "v@example.com")
    stranger = await actor(make_actor, db_session, storage, inbound, "s@example.com")
    await invite(owner, trip, "v@example.com", "viewer")
    for who in (viewer, stranger):
        r = await upload_file(who, ICS, "a.ics", trip_id=trip)
        assert r.status_code == 404
    assert (await upload_file(viewer, ICS, "a.ics", trip_id=str(uuid.uuid4()))).status_code == 404
    assert (await upload_file(viewer, ICS, "a.ics", trip_id="nope")).status_code == 422
    assert await rows(db_session) == [] and stored_files(inbound) == []


async def test_editor_trip_is_preselected(make_actor, db_session, storage, inbound) -> None:  # type: ignore[no-untyped-def]
    a = await actor(make_actor, db_session, storage, inbound)
    trip = await new_trip(a)
    r = await upload_file(a, ICS, "a.ics", trip_id=trip)
    assert r.status_code == 201
    assert {d["trip_id"] for d in r.json()["drafts"]} == {trip}


# --- confirm: each booking gets its own attachment --------------------------------------------


async def test_confirming_drafts_attaches_copies_and_deletes_the_import(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    user = await user_of(db_session, a)
    trip = await new_trip(a)
    out = (await upload_file(a, ICS, "trip.ics", trip_id=trip)).json()
    assert await quota.storage_used(db_session, user.id) == len(ICS)  # the pending file counts
    (row,) = await rows(db_session)
    key = row.raw_object_key
    assert key is not None

    first = await a.post(confirm_url(out["id"], 0), body(trip, provider="One"))
    assert first.status_code == 201, first.text
    assert first.json()["has_attachment"] is True
    assert len(await inbound.list_blobs()) == 1  # still needed for the second draft
    second = await a.post(confirm_url(out["id"], 1), body(trip, provider="Two"))
    assert second.status_code == 201, second.text

    assert await inbound.list_blobs() == []  # the import file is gone after the last draft
    await db_session.refresh(row)
    assert row.status == "parsed" and row.raw_object_key is None
    assert (await a.get(f"{BASE}/{out['id']}")).json()["raw_available"] is False
    assert await quota.storage_used(db_session, user.id) == 2 * len(ICS)  # two attachments

    bookings = list((await db_session.scalars(select(Booking))).all())
    assert {b.source for b in bookings} == {"file"}
    assert len({b.attachment_key for b in bookings}) == 2
    for b in (first.json(), second.json()):
        assert b["attachment_version"] >= 1
        r = await a.get(f"/api/trips/{trip}/bookings/{b['id']}/attachment")
        assert r.status_code == 200 and r.content == ICS


ICS3 = ICS.replace(
    b"END:VCALENDAR",
    b"BEGIN:VEVENT\r\nUID:3@x\r\nDTSTART:20261102T120000Z\r\nSUMMARY:Dinner\r\nEND:VEVENT\r\nEND:VCALENDAR",
)


async def test_quota_failure_on_confirm_rolls_back_with_413(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    size = len(ICS3)
    a = await actor(
        make_actor,
        db_session,
        storage,
        inbound,
        user_storage_quota_mb=2 * size / (1024 * 1024),
    )
    user = await user_of(db_session, a)
    trip = await new_trip(a)
    out = (await upload_file(a, ICS3, "trip.ics", trip_id=trip)).json()
    assert len(out["drafts"]) == 3
    assert await quota.storage_used(db_session, user.id) == size
    assert (await a.post(confirm_url(out["id"], 0), body(trip))).status_code == 201
    assert await quota.storage_used(db_session, user.id) == 2 * size  # file + one copy
    r = await a.post(confirm_url(out["id"], 1), body(trip))
    assert r.status_code == 413 and r.json()["code"] == "storage_quota_exceeded"
    assert (await db_session.scalar(select(func.count()).select_from(Booking))) == 1
    got = (await a.get(f"{BASE}/{out['id']}")).json()
    assert got["status"] == "needs_review" and got["raw_available"] is True
    assert got["drafts"][1]["confirmed_booking_id"] is None
    assert len(stored_files(storage)) == 1  # no blob left by the failed attach
    assert await quota.storage_used(db_session, user.id) == 2 * size


async def test_last_confirm_counts_the_vanishing_import_file_out(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    size = len(ICS)
    a = await actor(
        make_actor, db_session, storage, inbound, user_storage_quota_mb=2 * size / (1024 * 1024)
    )
    user = await user_of(db_session, a)
    trip = await new_trip(a)
    out = (await upload_file(a, ICS, "trip.ics", trip_id=trip)).json()
    assert (await a.post(confirm_url(out["id"], 0), body(trip))).status_code == 201
    assert await quota.storage_used(db_session, user.id) == 2 * size
    assert (await a.post(confirm_url(out["id"], 1), body(trip))).status_code == 201
    assert await quota.storage_used(db_session, user.id) == 2 * size


async def test_one_dismissed_one_confirmed_leaves_one_attachment(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    user = await user_of(db_session, a)
    trip = await new_trip(a)
    out = (await upload_file(a, ICS, "trip.ics", trip_id=trip)).json()
    assert (await a.post(f"{BASE}/{out['id']}/drafts/0/dismiss")).status_code == 200
    r = await a.post(confirm_url(out["id"], 1), body(trip))
    assert r.status_code == 201 and r.json()["has_attachment"] is True
    assert await inbound.list_blobs() == []
    assert await quota.storage_used(db_session, user.id) == len(ICS)
    assert (await a.get(f"{BASE}/{out['id']}")).json()["status"] == "parsed"


async def test_unreadable_import_blob_confirms_without_attachment(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    trip = await new_trip(a)
    out = (await upload_file(a, ICS, "trip.ics", trip_id=trip)).json()
    (blob,) = stored_files(inbound)
    blob.unlink()
    for i in (0, 1):
        r = await a.post(confirm_url(out["id"], i), body(trip))
        assert r.status_code == 201, r.text
        assert r.json()["has_attachment"] is False
    got = (await a.get(f"{BASE}/{out['id']}")).json()
    assert got["status"] == "parsed" and got["raw_available"] is False


# --- multipart cleanup ------------------------------------------------------------------------


class _SpyParser(MultiPartParser):
    seen: list[_SpyParser] = []  # noqa: RUF012

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, **kwargs)
        self.seen.append(self)


async def test_413_closes_the_multipart_files(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, monkeypatch
) -> None:
    _SpyParser.seen = []
    monkeypatch.setattr("rumbo.common.uploads.MultiPartParser", _SpyParser)
    monkeypatch.setattr("rumbo.common.uploads._MULTIPART_SLACK", 200)
    a = await actor(make_actor, db_session, storage, inbound, document_max_bytes=100)
    boundary = "xbound"
    payload = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.ics"\r\n'
        "Content-Type: text/calendar\r\n\r\n"
    ).encode() + b"x" * 5000

    async def stream():  # type: ignore[no-untyped-def]
        # no Content-Length: the size cap trips while the parser is reading the stream
        for i in range(0, len(payload), 500):
            yield payload[i : i + 500]

    r = await a.client.post(
        FILES_URL,
        content=stream(),
        headers={**a._headers(), "content-type": f"multipart/form-data; boundary={boundary}"},
    )
    assert r.status_code == 413
    # and the in-limit-framing case: file larger than the limit read after a complete parse
    r2 = await upload_file(a, ICS + b"x" * 100, "a.ics")
    assert r2.status_code == 413
    assert len(_SpyParser.seen) >= 1
    for parser in _SpyParser.seen:
        assert all(f.closed for f in parser._files_to_close_on_error)  # noqa: SLF001


# --- dismiss / ignore -------------------------------------------------------------------------


async def test_dismissing_all_drafts_deletes_the_file(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    user = await user_of(db_session, a)
    before = await quota.storage_used(db_session, user.id)
    out = (await upload_file(a, ICS, "trip.ics")).json()
    for i in (0, 1):
        r = await a.post(f"{BASE}/{out['id']}/drafts/{i}/dismiss")
        assert r.status_code == 200
    assert r.json()["raw_available"] is False and r.json()["status"] == "parsed"
    assert await inbound.list_blobs() == []
    assert await quota.storage_used(db_session, user.id) == before
    assert (await db_session.scalar(select(func.count()).select_from(Booking))) == 0


async def test_ignoring_deletes_the_file(make_actor, db_session, storage, inbound) -> None:  # type: ignore[no-untyped-def]
    a = await actor(make_actor, db_session, storage, inbound)
    user = await user_of(db_session, a)
    before = await quota.storage_used(db_session, user.id)
    out = (await upload_file(a, ICS, "trip.ics")).json()
    r = await a.post(f"{BASE}/{out['id']}/ignore")
    assert r.status_code == 200 and r.json()["raw_available"] is False
    assert await inbound.list_blobs() == []
    assert await quota.storage_used(db_session, user.id) == before


# --- isolation --------------------------------------------------------------------------------


async def test_another_user_gets_404_on_every_call(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    b = await actor(make_actor, db_session, storage, inbound, "b@example.com")
    trip = await new_trip(b)
    out = (await upload_file(a, ICS, "trip.ics")).json()
    eid = out["id"]
    assert (await b.get(f"{BASE}/{eid}")).status_code == 404
    assert (await b.post(confirm_url(eid, 0), body(trip))).status_code == 404
    assert (await b.post(f"{BASE}/{eid}/drafts/0/dismiss")).status_code == 404
    assert (await b.post(f"{BASE}/{eid}/ignore")).status_code == 404
    assert (await b.post(f"{BASE}/{eid}/retry")).status_code == 404
    assert len(await inbound.list_blobs()) == 1


# --- failed file rows -------------------------------------------------------------------------


async def test_failed_file_row_lists_and_retries_keeping_the_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    trip = await new_trip(a)
    eid = await make_email(db_session, a, status="failed", error="file_unreadable", drafts=[])
    row = await db_session.get(InboundEmail, eid)
    assert row is not None
    row.kind, row.file_name, row.file_size = "file", "t.pdf", 10
    row.extracted = {"trip_id": trip}  # what a failed file row keeps: no `bookings` key
    await db_session.flush()

    listed = {x["id"]: x for x in (await a.get(BASE)).json()}
    assert listed[str(eid)]["drafts"] == [] and listed[str(eid)]["kind"] == "file"
    r = await a.post(f"{BASE}/{eid}/retry")
    assert r.status_code == 200 and r.json()["status"] == "pending"
    await db_session.refresh(row)
    assert row.extracted == {"trip_id": trip}
    assert (row.extraction_attempts, row.error) == (0, None)
    assert row.received_at == NOW


async def test_retry_without_the_file_is_409(make_actor, db_session, storage, inbound) -> None:  # type: ignore[no-untyped-def]
    a = await actor(make_actor, db_session, storage, inbound)
    eid = await make_email(db_session, a, status="failed", error="x", raw_key=None, drafts=[])
    row = await db_session.get(InboundEmail, eid)
    assert row is not None
    row.kind = "file"
    await db_session.flush()
    assert (await a.post(f"{BASE}/{eid}/retry")).status_code == 409


# --- the same file again (rumbo-11y.320) ------------------------------------------------------


async def upload_again(a, data: bytes, name: str = "a.ics"):  # type: ignore[no-untyped-def]
    return await a.client.post(
        f"{FILES_URL}?again=true",
        files={"file": (name, data, "application/octet-stream")},
        headers=a._headers(),
    )


async def test_same_file_waiting_for_review_returns_the_existing_entry(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    first = await upload_file(a, ICS, "trip.ics")
    assert first.status_code == 201 and first.json()["already_waiting"] is False
    for r in (await upload_file(a, ICS, "other name.ics"), await upload_again(a, ICS)):
        assert r.status_code == 200, r.text
        assert r.json()["id"] == first.json()["id"]
        assert r.json()["already_waiting"] is True and r.json()["status"] == "needs_review"
    assert len(await rows(db_session)) == 1 and len(stored_files(inbound)) == 1


async def test_same_pdf_still_pending_makes_no_ai_call_and_spends_no_limit(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, llm, monkeypatch
) -> None:
    ran: list[Any] = []

    async def record(*args: Any) -> str:
        ran.append(args)
        return "skipped"

    monkeypatch.setattr("rumbo.bookings.inbox_router.extraction.extract_file", record)
    checked: list[Any] = []
    original = inbox_service.ai_service.check_daily_limit

    async def spy(*args: Any) -> None:
        checked.append(args)
        await original(*args)

    monkeypatch.setattr(inbox_service.ai_service, "check_daily_limit", spy)
    a = await actor(make_actor, db_session, storage, inbound)
    await save_key(a)
    first = await upload_file(a, PDF, "t.pdf")
    assert first.status_code == 202
    second = await upload_file(a, PDF, "t.pdf")
    assert second.status_code == 200, second.text
    assert second.json()["id"] == first.json()["id"]
    assert second.json()["already_waiting"] is True
    assert len(ran) == 1 and len(checked) == 1
    assert llm.requests == [] and len(await rows(db_session)) == 1


async def test_same_file_waiting_is_reported_even_with_a_full_quota(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(
        make_actor, db_session, storage, inbound, user_storage_quota_mb=len(ICS) / (1024 * 1024)
    )
    assert (await upload_file(a, ICS, "trip.ics")).status_code == 201
    r = await upload_file(a, ICS, "trip.ics")
    assert r.status_code == 200 and r.json()["already_waiting"] is True


async def test_another_users_same_file_is_unaffected(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    b = await actor(make_actor, db_session, storage, inbound, "b@example.com")
    trip = await new_trip(a)
    first = await upload_file(a, ICS, "trip.ics")
    r = await upload_file(b, ICS, "trip.ics")
    assert r.status_code == 201 and r.json()["already_waiting"] is False
    assert r.json()["id"] != first.json()["id"]
    assert (await a.post(confirm_url(first.json()["id"], 0), body(trip))).status_code == 201
    c = await actor(make_actor, db_session, storage, inbound, "c@example.com")
    assert (await upload_file(c, ICS, "trip.ics")).status_code == 201


async def test_ignored_or_dismissed_file_can_be_imported_again(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    first = (await upload_file(a, ICS, "trip.ics")).json()
    assert (await a.post(f"{BASE}/{first['id']}/ignore")).status_code == 200
    second = await upload_file(a, ICS, "trip.ics")
    assert second.status_code == 201 and second.json()["id"] != first["id"]
    for i in (0, 1):
        assert (await a.post(f"{BASE}/{second.json()['id']}/drafts/{i}/dismiss")).status_code == 200
    third = await upload_file(a, ICS, "trip.ics")
    assert third.status_code == 201 and third.json()["already_waiting"] is False


@pytest.mark.parametrize(
    ("status", "error", "purged"),
    [("failed", "file_unreadable", False), ("needs_review", None, True)],
    ids=["failed", "purged"],
)
async def test_failed_or_purged_file_can_be_imported_again(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, status, error, purged
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    first = (await upload_file(a, ICS, "trip.ics")).json()
    row = await db_session.get(InboundEmail, uuid.UUID(first["id"]))
    assert row is not None
    row.status, row.error = status, error
    if purged:
        row.raw_object_key = None
    await db_session.flush()
    r = await upload_file(a, ICS, "trip.ics")
    assert r.status_code == 201 and r.json()["id"] != first["id"]


async def test_confirmed_file_needs_an_explicit_import_again(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    trip = await new_trip(a)
    first = (await upload_file(a, ICS, "trip.ics")).json()
    assert (await a.post(confirm_url(first["id"], 0), body(trip))).status_code == 201
    assert (await a.post(f"{BASE}/{first['id']}/drafts/1/dismiss")).status_code == 200
    blobs = len(stored_files(inbound))

    r = await upload_file(a, ICS, "trip.ics")
    assert r.status_code == 409, r.text
    assert r.json()["code"] == "file_already_imported"
    assert len(await rows(db_session)) == 1 and len(stored_files(inbound)) == blobs

    again = await upload_again(a, ICS)
    assert again.status_code == 201, again.text
    assert again.json()["id"] != first["id"] and again.json()["already_waiting"] is False
    # the new entry is now the one waiting
    r = await upload_file(a, ICS, "trip.ics")
    assert r.status_code == 200 and r.json()["id"] == again.json()["id"]


async def test_confirmed_then_ignored_file_still_needs_import_again(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    trip = await new_trip(a)
    first = (await upload_file(a, ICS, "trip.ics")).json()
    assert (await a.post(confirm_url(first["id"], 0), body(trip))).status_code == 201
    assert (await a.post(f"{BASE}/{first['id']}/ignore")).status_code == 200
    r = await upload_file(a, ICS, "trip.ics")
    assert r.status_code == 409 and r.json()["code"] == "file_already_imported"


@pytest.mark.parametrize("what", ["booking", "trip"])
async def test_deleted_bookings_do_not_count_as_imported(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound, what
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    trip = await new_trip(a)
    first = (await upload_file(a, ICS, "trip.ics")).json()
    booking = (await a.post(confirm_url(first["id"], 0), body(trip))).json()
    assert (await a.post(f"{BASE}/{first['id']}/drafts/1/dismiss")).status_code == 200
    url = f"/api/trips/{trip}" + (f"/bookings/{booking['id']}" if what == "booking" else "")
    assert (await a.client.delete(url, headers=a._headers())).status_code == 204
    assert (await upload_file(a, ICS, "trip.ics")).status_code == 201


async def test_removed_member_is_not_told_about_the_trips_bookings(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    owner = await make_actor("o@example.com")
    trip = await new_trip(owner)
    a = await actor(make_actor, db_session, storage, inbound)
    await invite(owner, trip, "a@example.com", "editor")
    first = (await upload_file(a, ICS, "trip.ics")).json()
    assert (await a.post(confirm_url(first["id"], 0), body(trip))).status_code == 201
    assert (await a.post(f"{BASE}/{first['id']}/drafts/1/dismiss")).status_code == 200
    assert (await upload_file(a, ICS, "trip.ics")).status_code == 409
    member = await user_of(db_session, a)
    url = f"/api/trips/{trip}/members/{member.id}"
    r = await owner.client.delete(url, headers=owner._headers())
    assert r.status_code == 204, r.text

    r = await upload_file(a, ICS, "trip.ics")
    assert r.status_code == 201, r.text
    assert r.json()["already_waiting"] is False


async def test_parallel_uploads_of_one_file_make_one_entry(  # type: ignore[no-untyped-def]
    database_url, settings, inbound
) -> None:
    engine = create_async_engine(database_url, poolclass=NullPool)
    maker = async_sessionmaker(engine, expire_on_commit=False)
    user_id = uuid.uuid4()
    async with maker() as s:
        s.add(User(id=user_id, email=f"{user_id}@example.com"))
        await s.commit()

    async def run() -> tuple[uuid.UUID, bool]:
        async with maker() as s:
            user = await s.get_one(User, user_id)
            row, waiting = await inbox_service.create_file_import(
                s, user, settings, inbound, ICS, "trip.ics", None, NOW
            )
            return row.id, waiting

    try:
        results = await asyncio.gather(*(run() for _ in range(4)))
        assert len({row_id for row_id, _ in results}) == 1
        assert sorted(waiting for _, waiting in results) == [False, True, True, True]
        assert len(stored_files(inbound)) == 1
    finally:
        async with maker() as s:
            await s.execute(delete(User).where(User.id == user_id))
            await s.commit()
        await engine.dispose()


# --- which trip holds the file (rumbo-11y.329) ------------------------------------------------


async def titled_trip(a, title: str) -> str:  # type: ignore[no-untyped-def]
    r = await a.post("/api/trips", {"title": title, "travel_style": "road_trip"})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def test_waiting_file_uploaded_from_another_trip_names_the_first_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    trip_a = await titled_trip(a, "Alpha")
    trip_b = await titled_trip(a, "Beta")
    first = await upload_file(a, ICS, "trip.ics", trip_id=trip_a)
    assert first.status_code == 201
    assert first.json()["waiting_trip_id"] is None and first.json()["waiting_trip_title"] is None
    r = await upload_file(a, ICS, "trip.ics", trip_id=trip_b)
    assert r.status_code == 200 and r.json()["already_waiting"] is True
    assert r.json()["waiting_trip_id"] == trip_a and r.json()["waiting_trip_title"] == "Alpha"


async def test_waiting_file_does_not_name_a_deleted_or_foreign_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    trip_a = await titled_trip(a, "Alpha")
    trip_b = await titled_trip(a, "Beta")
    first = await upload_file(a, ICS, "trip.ics", trip_id=trip_a)
    row = await db_session.get(InboundEmail, uuid.UUID(first.json()["id"]))
    assert row is not None
    row.extracted = {"trip_id": str(uuid.uuid4())}  # a trip the user never belonged to
    await db_session.flush()
    r = await upload_file(a, ICS, "trip.ics", trip_id=trip_b)
    assert r.status_code == 200
    assert r.json()["waiting_trip_id"] is None and r.json()["waiting_trip_title"] is None
    row.extracted = {"trip_id": trip_a}
    trip = await db_session.get(Trip, uuid.UUID(trip_a))
    assert trip is not None
    trip.deleted_at = datetime.now(UTC)
    await db_session.flush()
    r = await upload_file(a, ICS, "trip.ics", trip_id=trip_b)
    assert r.json()["waiting_trip_id"] is None and r.json()["waiting_trip_title"] is None


async def test_already_added_file_names_the_trip_that_holds_the_bookings(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    trip_a = await titled_trip(a, "Alpha")
    trip_b = await titled_trip(a, "Beta")
    first = (await upload_file(a, ICS, "trip.ics", trip_id=trip_a)).json()
    assert (await a.post(confirm_url(first["id"], 0), body(trip_a))).status_code == 201
    assert (await a.post(f"{BASE}/{first['id']}/drafts/1/dismiss")).status_code == 200
    r = await upload_file(a, ICS, "trip.ics", trip_id=trip_b)
    assert r.status_code == 409 and r.json()["code"] == "file_already_imported"
    assert r.json()["trip_id"] == trip_a and r.json()["trip_title"] == "Alpha"


async def test_already_added_file_names_one_of_the_users_trips(  # type: ignore[no-untyped-def]
    make_actor, db_session, storage, inbound
) -> None:
    a = await actor(make_actor, db_session, storage, inbound)
    trip_a = await titled_trip(a, "Alpha")
    trip_b = await titled_trip(a, "Beta")
    first = (await upload_file(a, ICS, "trip.ics", trip_id=trip_a)).json()
    assert (await a.post(confirm_url(first["id"], 0), body(trip_a))).status_code == 201
    assert (await a.post(f"{BASE}/{first['id']}/drafts/1/dismiss")).status_code == 200
    # the same bytes also saved into trip B: the answer names a trip the user is a member of
    second = (await upload_again(a, ICS)).json()
    assert (await a.post(confirm_url(second["id"], 0), body(trip_b))).status_code == 201
    assert (await a.post(f"{BASE}/{second['id']}/drafts/1/dismiss")).status_code == 200
    r = await upload_file(a, ICS, "trip.ics", trip_id=trip_a)
    assert r.status_code == 409
    assert r.json()["trip_id"] in (trip_a, trip_b)
    assert r.json()["trip_title"] == {trip_a: "Alpha", trip_b: "Beta"}[r.json()["trip_id"]]
