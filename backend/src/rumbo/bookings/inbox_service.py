"""Import review: the user's inbound emails and their drafts (rumbo-2m3.4).

Everything is scoped to the current user's own emails (others are 404). Drafts are untrusted
proposals: a Booking only comes from `confirm_draft`, with the fields the client sends,
validated by the bookings service, in a trip where the user is editor. Draft state lives in
`extracted.bookings[i]` (`confirmed_booking_id`, `dismissed`) and changes under a row lock,
together with the Booking insert, so a draft yields at most one booking.
File imports (rumbo-3br) are rows with `kind` "file": the upload stores the file encrypted,
confirming a draft attaches a copy of it to the new booking and the file is deleted once all
drafts are handled. The same bytes are not imported twice (rumbo-11y.320): while an entry of the
user waits for review the upload returns it, and once a booking of it was saved a second import
must be asked for explicitly.
"""

import copy
import errno
import hashlib
import logging
import re
import uuid
from datetime import datetime, timedelta
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import select, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import service as ai_service
from rumbo.ai_settings.deps import require_ai
from rumbo.auth.models import User
from rumbo.bookings import service
from rumbo.bookings.extraction import FILE_RUN_TIMEOUT, MAX_PDF_BYTES
from rumbo.bookings.inbound import mail_context, read_stored_blob
from rumbo.bookings.inbox_schemas import (
    ConfirmDraftIn,
    ConfirmedBookingOut,
    DraftOut,
    DraftPlaceOut,
    InboundEmailOut,
)
from rumbo.bookings.models import Booking, InboundEmail
from rumbo.bookings.schemas import BookingOut
from rumbo.common.crypto import SecretDecryptionError, get_cipher
from rumbo.common.errors import CodedHTTPException, StorageUnavailable
from rumbo.common.storage import FileStorage, InvalidStorageKey, StorageError
from rumbo.config import Settings
from rumbo.documents import quota
from rumbo.trips.access import get_trip_access
from rumbo.trips.models import Place, Trip, TripMember

logger = logging.getLogger(__name__)

DEFAULT_STATUSES = ("pending", "needs_review", "failed")

# Window during which a freshly uploaded PDF or image is "in flight": the upload sets
# `next_attempt_at` this far ahead so the 60 s extraction job leaves the row to the run started
# after the response. That run is cut off after `FILE_RUN_TIMEOUT` (4 min, then backoff), so the
# window is that plus a 2 minute margin: a lost run (worker kill) shows 'Reading...' for at most
# 6 minutes before the job recovers the row, and the job never overlaps a live run.
FILE_INFLIGHT_WINDOW = FILE_RUN_TIMEOUT + timedelta(minutes=2)
AI_FILE_TYPES = ("application/pdf", "image/jpeg", "image/png", "image/webp")
_MAX_FILE_NAME = 200
UNSUPPORTED_MESSAGE = (
    "This file type can't be imported. Use a PDF, JPEG, PNG, WebP, .pkpass or .ics file."
)


ALREADY_IMPORTED_MESSAGE = "The bookings from this file were already added."
PDF_TOO_LARGE_MESSAGE = "This PDF is too large to read. Use a file under 4 MB."


def _conflict(message: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, message)


def _drafts(row: InboundEmail) -> list[dict[str, Any]]:
    # A failed file row only has {"trip_id": ...} (no "bookings"): no drafts.
    drafts = (row.extracted or {}).get("bookings")
    return drafts if isinstance(drafts, list) else []


def _place_id(value: object) -> uuid.UUID | None:
    try:
        return uuid.UUID(str(value)) if value else None
    except ValueError:
        return None


async def to_out(db: AsyncSession, row: InboundEmail) -> InboundEmailOut:
    raw = [(i, d) for i, d in enumerate(_drafts(row)) if isinstance(d, dict)]
    ids = {
        pid
        for _, d in raw
        for pid in (_place_id(d.get("start_place_id")), _place_id(d.get("end_place_id")))
        if pid is not None
    }
    places: dict[uuid.UUID, DraftPlaceOut] = {}
    if ids:
        found = await db.execute(
            select(Place.id, Place.name, Place.timezone).where(Place.id.in_(ids))
        )
        places = {r.id: DraftPlaceOut(id=r.id, name=r.name, timezone=r.timezone) for r in found}
    drafts = []
    for i, d in raw:
        start = places.get(pid) if (pid := _place_id(d.get("start_place_id"))) else None
        end = places.get(pid) if (pid := _place_id(d.get("end_place_id"))) else None
        zone = d.get("timezone") or (start.timezone if start else None)
        drafts.append(
            DraftOut.model_validate(
                {**d, "index": i, "timezone": zone, "start_place": start, "end_place": end}
            )
        )
    return InboundEmailOut(
        id=row.id,
        received_at=row.received_at,
        subject=row.subject,
        sender=row.sender,
        status=row.status,
        error=row.error,
        drafts=drafts,
        raw_available=row.raw_object_key is not None,
        kind="file" if row.kind == "file" else "email",
        file_name=row.file_name,
    )


async def _get(db: AsyncSession, user: User, email_id: uuid.UUID, *, lock: bool) -> InboundEmail:
    query = select(InboundEmail).where(InboundEmail.id == email_id, InboundEmail.user_id == user.id)
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    row = await db.scalar(query)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Email not found")
    return row


async def list_emails(
    db: AsyncSession, user: User, statuses: tuple[str, ...] | None
) -> list[InboundEmailOut]:
    rows = await db.scalars(
        select(InboundEmail)
        .where(
            InboundEmail.user_id == user.id,
            InboundEmail.status.in_(statuses or DEFAULT_STATUSES),
        )
        .order_by(InboundEmail.received_at.desc(), InboundEmail.id)
    )
    return [await to_out(db, r) for r in rows]


async def get_email(db: AsyncSession, user: User, email_id: uuid.UUID) -> InboundEmailOut:
    return await to_out(db, await _get(db, user, email_id, lock=False))


def _open_draft(row: InboundEmail, index: int) -> dict[str, Any]:
    """The draft at `index` of a row awaiting review, or 404 / 409."""
    if row.status != "needs_review":
        raise _conflict("This email is not awaiting review")
    drafts = _drafts(row)
    if not 0 <= index < len(drafts) or not isinstance(drafts[index], dict):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Draft not found")
    if drafts[index].get("confirmed_booking_id") or drafts[index].get("dismissed"):
        raise _conflict("This draft was already handled")
    return drafts[index]


def _release_file(row: InboundEmail) -> str | None:
    """File rows: forget the stored import file (key cleared in the caller's transaction) and
    return its key; the caller deletes the blob after the commit."""
    if row.kind != "file" or row.raw_object_key is None:
        return None
    key, row.raw_object_key = row.raw_object_key, None
    return key


async def _delete_import_blob(storage: FileStorage, key: str | None) -> None:
    """Best effort, after the commit that cleared the key: a failure leaves an unreferenced blob
    that the purge job's orphan sweep removes."""
    if key is None:
        return
    try:
        await storage.delete(key)
    except OSError, InvalidStorageKey:
        logger.warning("import file blob could not be deleted")


def _store(row: InboundEmail, drafts: list[dict[str, Any]]) -> str | None:
    """Write the drafts back (a new object, so the JSONB change is detected) and finish the row
    once every draft is confirmed or dismissed. Returns the key of an import file to delete after
    the commit (file rows that are finished)."""
    row.extracted = {**(row.extracted or {}), "bookings": drafts}
    if all(d.get("confirmed_booking_id") or d.get("dismissed") for d in drafts):
        row.status = "parsed"
        return _release_file(row)
    return None


async def confirm_draft(
    db: AsyncSession,
    user: User,
    email_id: uuid.UUID,
    index: int,
    body: ConfirmDraftIn,
    *,
    storage: FileStorage,
    inbound: FileStorage,
    settings: Settings,
) -> ConfirmedBookingOut:
    """Create the booking of a draft. A file row gives each booking its own sealed copy of the
    import file as its attachment (a quota failure rolls everything back with 413); the stored
    import file is deleted once the last draft is handled."""
    row = await _get(db, user, email_id, lock=True)
    _open_draft(row, index)
    access = await get_trip_access(db, user, body.trip_id, "editor")
    attached_key: str | None = None
    attaching = False
    original_missing = False
    # The import file is deleted with the last open draft, so only then it stops counting.
    last_open = all(
        d.get("confirmed_booking_id") or d.get("dismissed")
        for i, d in enumerate(_drafts(row))
        if i != index
    )
    try:
        booking = await service.add_booking(
            db,
            access,
            body.booking,
            source="file" if row.kind == "file" else "email",
            inbound_email_id=row.id,
            default_travellers=[user.id],
        )
        if row.kind == "file" and row.raw_object_key is not None:
            try:
                data = await read_stored_blob(inbound, row.id, row.raw_object_key)
            except OSError, SecretDecryptionError, ValueError:
                logger.warning("import file could not be read for the attachment")
                original_missing = True
            else:
                attaching = True
                attached_key = await service.attach_copy(
                    db,
                    storage,
                    booking,
                    user.id,
                    data,
                    quota_bytes=settings.user_storage_quota_bytes,
                    replacing=(row.file_size or 0) if last_open else 0,
                )
        drafts = copy.deepcopy(_drafts(row))
        drafts[index]["confirmed_booking_id"] = str(booking.id)
        stale_key = _store(row, drafts)
        await db.commit()
    except IntegrityError:
        await db.rollback()
        await _discard_attached(storage, attached_key)
        # A concurrent insert of the same id: judge it like create_booking does, so another
        # trip's booking id is not revealed.
        existing = await db.get(Booking, body.booking.id) if body.booking.id is not None else None
        raise service.id_taken(
            existing.trip_id if existing is not None else None, body.trip_id
        ) from None
    except BaseException:
        if attaching:  # drop the booking added above; other errors leave the session as before
            await db.rollback()
        await _discard_attached(storage, attached_key)
        raise
    await _delete_import_blob(inbound, stale_key)
    if attached_key is not None:
        await db.refresh(booking)  # the attachment update refreshed server-side columns
    return ConfirmedBookingOut(
        **BookingOut.from_model(booking).model_dump(), original_missing=original_missing
    )


async def _discard_attached(storage: FileStorage, key: str | None) -> None:
    if key is not None:
        await service.discard_blob(storage, key)


async def dismiss_draft(
    db: AsyncSession, user: User, email_id: uuid.UUID, index: int, inbound: FileStorage
) -> InboundEmailOut:
    row = await _get(db, user, email_id, lock=True)
    _open_draft(row, index)
    drafts = copy.deepcopy(_drafts(row))
    drafts[index]["dismissed"] = True
    stale_key = _store(row, drafts)
    await db.commit()
    await _delete_import_blob(inbound, stale_key)
    return await to_out(db, row)


async def ignore_email(
    db: AsyncSession, user: User, email_id: uuid.UUID, inbound: FileStorage
) -> InboundEmailOut:
    row = await _get(db, user, email_id, lock=True)
    if row.status not in ("needs_review", "failed", "pending"):
        raise _conflict("This email cannot be ignored")
    row.status = "ignored"
    stale_key = _release_file(row)
    await db.commit()
    await _delete_import_blob(inbound, stale_key)
    return await to_out(db, row)


async def retry_email(db: AsyncSession, user: User, email_id: uuid.UUID) -> InboundEmailOut:
    """Back to `pending` for another extraction; only failed mails whose raw copy still exists.
    A file row keeps `extracted` (the trip chosen at upload); the job picks it up."""
    row = await _get(db, user, email_id, lock=True)
    if row.status != "failed":
        raise _conflict("Only failed emails can be retried")
    if row.raw_object_key is None:
        raise _conflict("The original email was deleted after the retention period")
    row.status = "pending"
    row.error = None
    row.extraction_attempts = 0
    row.next_attempt_at = None
    await db.commit()
    return await to_out(db, row)


# --- file upload ----------------------------------------------------------------------------


def clean_file_name(raw: str | None) -> str:
    """Display name only (never a path): last path segment, control characters dropped, blanks
    collapsed, at most 200 characters."""
    name = (raw or "").replace("\\", "/").rsplit("/", 1)[-1]
    name = re.sub(r"[\x00-\x1f\x7f]", "", name)
    name = " ".join(name.split())[:_MAX_FILE_NAME].strip()
    return name or "file"


async def _find_duplicate(
    db: AsyncSession, user: User, content_hash: str, *, again: bool
) -> InboundEmail | None:
    """The user's entry for these bytes that still waits for review (ignored, failed, handled and
    purged rows don't), else None. 409 `file_already_imported` when a booking saved from the same
    bytes still exists in a trip of the user, unless the caller asked to import `again`."""
    same = (
        InboundEmail.user_id == user.id,
        InboundEmail.kind == "file",
        InboundEmail.content_hash == content_hash,
    )
    waiting = await db.scalar(
        select(InboundEmail)
        .where(
            *same,
            InboundEmail.status.in_(("pending", "needs_review")),
            InboundEmail.raw_object_key.is_not(None),
        )
        .order_by(InboundEmail.received_at.desc(), InboundEmail.id)
        .limit(1)
    )
    if waiting is not None or again:
        return waiting
    imported = (
        await db.execute(
            select(Trip.id, Trip.title)
            .select_from(Booking)
            .join(InboundEmail, InboundEmail.id == Booking.inbound_email_id)
            .join(Trip, Trip.id == Booking.trip_id)
            # only trips the user is still a member of (get_trip_access): nothing leaks about others
            .join(TripMember, (TripMember.trip_id == Trip.id) & (TripMember.user_id == user.id))
            .where(*same, Booking.deleted_at.is_(None), Trip.deleted_at.is_(None))
            .order_by(Booking.created_at, Booking.id)
            .limit(1)
        )
    ).first()
    if imported is not None:
        raise FileAlreadyImported(imported[0], imported[1])
    return None


class FileAlreadyImported(CodedHTTPException):
    """409 `file_already_imported`; names the trip (of the user) that holds the bookings."""

    def __init__(self, trip_id: uuid.UUID, trip_title: str) -> None:
        super().__init__(409, "file_already_imported", ALREADY_IMPORTED_MESSAGE)
        self.trip_id = trip_id
        self.trip_title = trip_title


async def waiting_trip(db: AsyncSession, user: User, row: InboundEmail) -> tuple[str, str] | None:
    """The trip a waiting file entry was uploaded for, when it still exists and the user is a
    member of it (id and title), else None."""
    # What the review screen preselects: the drafts' trip once read, else the one chosen at upload.
    raw = next((d["trip_id"] for d in _drafts(row) if d.get("trip_id")), None)
    if raw is None and isinstance(row.extracted, dict):
        raw = row.extracted.get("trip_id")
    try:
        trip_id = uuid.UUID(str(raw))
    except ValueError:
        return None
    found = (
        await db.execute(
            select(Trip.id, Trip.title)
            .join(TripMember, (TripMember.trip_id == Trip.id) & (TripMember.user_id == user.id))
            .where(Trip.id == trip_id, Trip.deleted_at.is_(None))
        )
    ).first()
    return (str(found[0]), found[1]) if found is not None else None


async def create_file_import(
    db: AsyncSession,
    user: User,
    settings: Settings,
    storage: FileStorage,
    data: bytes,
    file_name: str | None,
    trip_id: uuid.UUID | None,
    now: datetime,
    *,
    again: bool = False,
) -> tuple[InboundEmail, bool]:
    """Validate and store one uploaded file as a pending `file` row (committed). Nothing is
    stored when a check fails. Extraction is the caller's next step. Returns the row and whether
    it is an earlier one that already waits for review (nothing stored, nothing to extract)."""
    if trip_id is not None:
        try:
            await get_trip_access(db, user, trip_id, "editor")
        except HTTPException:  # viewer, foreign or deleted trip: one answer, no leak
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Trip not found") from None
    content_type = service.sniff(data)
    if content_type is None:
        raise CodedHTTPException(415, "unsupported_file_type", UNSUPPORTED_MESSAGE)
    content_hash = hashlib.sha256(data).hexdigest()
    # One upload per user at a time from the duplicate check to the insert, so parallel uploads of
    # the same file cannot both pass it. Released by the commit (or the rollback on an error).
    await db.execute(
        text("SELECT pg_advisory_xact_lock(hashtextextended(:k, 0))"),
        {"k": f"file_import:{user.id}"},
    )
    waiting = await _find_duplicate(db, user, content_hash, again=again)
    if waiting is not None:
        await db.commit()
        return waiting, True
    if content_type == "application/pdf" and len(data) > MAX_PDF_BYTES:
        # The reader would fail it later with no retry: refuse it now, store and count nothing.
        raise CodedHTTPException(413, "pdf_too_large", PDF_TOO_LARGE_MESSAGE)
    await quota.ensure_room(db, user.id, settings.user_storage_quota_bytes, len(data))
    if content_type in AI_FILE_TYPES:
        await require_ai(user, db)
        await ai_service.check_daily_limit(db, user.id, "extraction", settings)

    row_id = uuid.uuid4()
    try:
        key = await storage.put_with(
            lambda k: get_cipher().encrypt_bytes(data, mail_context(row_id, k))
        )
    except StorageError as exc:
        # Class name and errno name only: the message and the cause can carry a storage path.
        code = errno.errorcode.get(getattr(exc.__cause__, "errno", None) or 0)
        logger.warning(
            "import file blob write failed: %s%s", type(exc).__name__, f" ({code})" if code else ""
        )
        raise StorageUnavailable() from exc
    name = clean_file_name(file_name)
    row = InboundEmail(
        id=row_id,
        user_id=user.id,
        message_id=f"file:{row_id}",
        content_hash=content_hash,
        received_at=now,
        subject=name,
        sender="",
        raw_object_key=key,
        status="pending",
        kind="file",
        file_name=name,
        file_content_type=content_type,
        file_size=len(data),
        extracted={"trip_id": str(trip_id)} if trip_id is not None else None,
        next_attempt_at=now + FILE_INFLIGHT_WINDOW,
    )
    try:
        db.add(row)
        await db.commit()
    except BaseException:
        await db.rollback()
        await _delete_import_blob(storage, key)
        raise
    return row, False
