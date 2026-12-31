"""Bookings of a trip, and their private attachment files.

Rows change through the ORM so `SyncMixin` bumps `version`. `attachment_key` is server-owned: it
is only ever set by `set_attachment` with a key the storage generated.
"""

import logging
import re
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

from fastapi import HTTPException, status
from pydantic import ValidationError
from sqlalchemy import delete, func, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.file_parsers import is_pkpass
from rumbo.bookings.models import Booking, BookingTraveller
from rumbo.bookings.schemas import BookingCreate, BookingOut, BookingUpdate, validate_details
from rumbo.bookings.transport_status import reset_status
from rumbo.common.crypto import SecretDecryptionError, get_cipher
from rumbo.common.errors import StorageUnavailable
from rumbo.common.storage import FileStorage, InvalidStorageKey, StorageError
from rumbo.documents import quota
from rumbo.trips.access import TripAccess
from rumbo.trips.locks import lock_trip
from rumbo.trips.lodgings_service import LODGING_BOOKING_TYPES, unlink_booking
from rumbo.trips.models import Day, Place, Stop, TripMember
from rumbo.trips.places import usable_in_trip

logger = logging.getLogger(__name__)

# Clients may send the common non-standard alias.
_CHECKED = ("price_minor", "currency", "starts_at", "ends_at")
_TYPE_ALIASES = {"image/jpg": "image/jpeg"}


def _invalid(message: str) -> HTTPException:
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, message)


_ID_TAKEN = "A booking with this id already exists"
# A client id used by a booking of another trip gets the same response as any invalid id, so the
# response does not reveal that the id exists.
_INVALID_ID = "Invalid booking id"


def id_taken(existing_trip_id: uuid.UUID | None, trip_id: uuid.UUID) -> HTTPException:
    """Same-trip duplicate: 409 (idempotent retries). Another trip's booking: invalid id."""
    if existing_trip_id is None or existing_trip_id == trip_id:
        return HTTPException(status.HTTP_409_CONFLICT, _ID_TAKEN)
    return _invalid(_INVALID_ID)


def _clean_details(details: dict[str, Any]) -> dict[str, Any]:
    """Blank strings mean "not set": drop them before validation."""
    return {k: v for k, v in details.items() if not (isinstance(v, str) and not v.strip())}


def _validated_details(
    booking_type: str, details: dict[str, Any], *, assistant: bool = False
) -> dict[str, Any]:
    try:
        return validate_details(booking_type, _clean_details(details), assistant=assistant)
    except ValidationError as error:
        first = error.errors()[0]
        loc = ".".join(str(p) for p in first["loc"])
        raise _invalid(
            f"details.{loc}: {first['msg']}" if loc else f"details: {first['msg']}"
        ) from None
    except ValueError as error:
        raise _invalid(str(error)) from None


async def _check_refs(
    db: AsyncSession,
    trip_id: uuid.UUID,
    stop_id: uuid.UUID | None,
    place_ids: tuple[uuid.UUID | None, ...],
) -> None:
    if stop_id is not None:
        found = await db.scalar(
            select(Stop.id)
            .join(Day, Day.id == Stop.day_id)
            .where(
                Stop.id == stop_id,
                Day.trip_id == trip_id,
                Stop.deleted_at.is_(None),
                Day.deleted_at.is_(None),
            )
        )
        if found is None:
            raise _invalid("stop_id must be a stop of this trip")
    for place_id in {p for p in place_ids if p is not None}:
        if not await usable_in_trip(db, trip_id, place_id):
            raise _invalid("place not found")


async def _place_timezone(
    db: AsyncSession,
    start_place_id: uuid.UUID | None,
    stop_id: uuid.UUID | None,
    end_place_id: uuid.UUID | None,
) -> str | None:
    """Zone of the first linked place: start place, the stop's place, end place."""
    place_id = start_place_id
    if place_id is None and stop_id is not None:
        place_id = await db.scalar(select(Stop.place_id).where(Stop.id == stop_id))
    place_id = place_id or end_place_id
    if place_id is None:
        return None
    return await db.scalar(select(Place.timezone).where(Place.id == place_id))


async def _checked_travellers(
    db: AsyncSession, trip_id: uuid.UUID, traveller_ids: list[uuid.UUID]
) -> list[uuid.UUID]:
    """The ids without duplicates; every one must be a member of the trip (422 otherwise)."""
    unique = list(dict.fromkeys(traveller_ids))
    if unique:
        found = await db.scalars(
            select(TripMember.user_id).where(
                TripMember.trip_id == trip_id, TripMember.user_id.in_(unique)
            )
        )
        if len(set(found)) != len(unique):
            raise _invalid("traveller_ids must be members of this trip")
    return unique


async def _write_travellers(
    db: AsyncSession, booking: Booking, traveller_ids: list[uuid.UUID]
) -> None:
    """Replace-all, then reload the relationship so the caller can build a `BookingOut`."""
    await db.execute(delete(BookingTraveller).where(BookingTraveller.booking_id == booking.id))
    for user_id in traveller_ids:
        db.add(BookingTraveller(booking_id=booking.id, user_id=user_id, trip_id=booking.trip_id))
    await db.flush()
    await db.refresh(booking, ["travellers"])


async def clear_travellers(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """Drop a member from every booking of the trip, soft-deleted ones included (their rows still
    hold the composite FK). Bumps the bookings' `version` so clients pull the change. Does not
    commit."""
    booking_ids = (
        delete(BookingTraveller)
        .where(BookingTraveller.trip_id == trip_id, BookingTraveller.user_id == user_id)
        .returning(BookingTraveller.booking_id)
    )
    removed = [row[0] for row in await db.execute(booking_ids)]
    if removed:
        await db.execute(
            update(Booking)
            .where(Booking.id.in_(removed))
            .values(version=Booking.version + 1, updated_at=func.now())
            .execution_options(synchronize_session=False)
        )


async def get_booking(
    db: AsyncSession, trip_id: uuid.UUID, booking_id: uuid.UUID, *, lock: bool = False
) -> Booking:
    query = select(Booking).where(
        Booking.id == booking_id, Booking.trip_id == trip_id, Booking.deleted_at.is_(None)
    )
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    booking = await db.scalar(query)
    if booking is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Booking not found")
    return booking


async def list_bookings(db: AsyncSession, trip_id: uuid.UUID) -> list[BookingOut]:
    rows = await db.scalars(
        select(Booking)
        .where(Booking.trip_id == trip_id, Booking.deleted_at.is_(None))
        .order_by(Booking.starts_at.asc().nulls_last(), Booking.created_at, Booking.id)
    )
    return [BookingOut.from_model(b) for b in rows]


async def read_booking(db: AsyncSession, trip_id: uuid.UUID, booking_id: uuid.UUID) -> BookingOut:
    return BookingOut.from_model(await get_booking(db, trip_id, booking_id))


async def add_booking(
    db: AsyncSession,
    access: TripAccess,
    body: BookingCreate,
    *,
    source: str = "manual",
    inbound_email_id: uuid.UUID | None = None,
    default_travellers: list[uuid.UUID] | None = None,
    assistant: bool = False,
) -> Booking:
    """Validate and add the booking to the session (flushed, not committed), so a caller can
    commit it together with its own changes. `source` and the email link are server-owned.
    `default_travellers` applies when the body does not send `traveller_ids` (email import).
    `assistant` validates a transport booking's details with the assistant models (a `note`,
    a flight without number); REST, sync and imports keep the strict ones."""
    trip_id = access.trip.id
    # Trip row first (as remove_member does): a concurrent removal commits before the
    # membership check below, or waits for this write.
    await lock_trip(db, trip_id)
    await _check_refs(db, trip_id, body.stop_id, (body.start_place_id, body.end_place_id))
    sent = "traveller_ids" in body.model_fields_set or default_travellers is None
    travellers = await _checked_travellers(
        db, trip_id, body.traveller_ids if sent else default_travellers or []
    )
    values = body.model_dump(exclude={"id", "details", "traveller_ids"})
    if values["timezone"] is None:
        values["timezone"] = await _place_timezone(
            db, body.start_place_id, body.stop_id, body.end_place_id
        )
    details = _validated_details(body.type, body.details, assistant=assistant)
    if body.id is not None:
        existing = await db.get(Booking, body.id)
        if existing is not None:
            raise id_taken(existing.trip_id, trip_id)
    booking = Booking(
        trip_id=trip_id, details=details, source=source, inbound_email_id=inbound_email_id, **values
    )
    if body.id is not None:
        booking.id = body.id
    db.add(booking)
    await db.flush()
    await _write_travellers(db, booking, travellers)
    return booking


async def create_booking(db: AsyncSession, access: TripAccess, body: BookingCreate) -> BookingOut:
    try:
        booking = await add_booking(db, access, body)
        await db.commit()
    except IntegrityError:
        # A concurrent create of the same id won the race: judge it like an existing row.
        await db.rollback()
        existing = await db.get(Booking, body.id) if body.id is not None else None
        raise id_taken(existing.trip_id if existing is not None else None, access.trip.id) from None
    return BookingOut.from_model(booking)


async def update_booking(
    db: AsyncSession, access: TripAccess, booking_id: uuid.UUID, body: BookingUpdate
) -> BookingOut:
    # Trip row before the booking row (lock order, see remove_member).
    await lock_trip(db, access.trip.id)
    booking = await get_booking(db, access.trip.id, booking_id, lock=True)
    changes = body.model_dump(exclude_unset=True)
    details = changes.pop("details", None)
    traveller_ids = changes.pop("traveller_ids", None)
    new_type = changes.get("type", booking.type)
    # Validate everything before touching the row, so a rejected PATCH leaves it unchanged.
    # A flight an assistant proposal created has no number: unchanged details stay valid.
    numberless = (
        booking.type == "flight"
        and new_type == "flight"
        and not (booking.details or {}).get("flight_number")
    )
    if "details" in body.model_fields_set:
        changes["details"] = _validated_details(new_type, details or {}, assistant=numberless)
    elif new_type != booking.type:
        # The stored details belong to the old type: a type change without details starts from {}.
        changes["details"] = _validated_details(new_type, {})
    merged = {n: changes.get(n, getattr(booking, n)) for n in _CHECKED}
    if (merged["price_minor"] is None) != (merged["currency"] is None):
        raise _invalid("price_minor and currency must be set together")
    if merged["starts_at"] and merged["ends_at"] and merged["ends_at"] < merged["starts_at"]:
        raise _invalid("ends_at must not be before starts_at")
    await _check_refs(
        db,
        access.trip.id,
        changes.get("stop_id"),
        # Only a changed id is re-checked; resending the stored one must not fail when its last
        # live stop is gone. A different id is always checked in full (rumbo-j9p.18).
        tuple(
            changes[f] if f in changes and changes[f] != getattr(booking, f) else None
            for f in ("start_place_id", "end_place_id")
        ),
    )
    new_travellers = (
        None
        if traveller_ids is None
        else await _checked_travellers(db, access.trip.id, traveller_ids)
    )
    # The live train status describes one train on one date between two places.
    train_changed = any(
        f in changes and changes[f] != getattr(booking, f)
        for f in ("starts_at", "start_place_id", "end_place_id")
    ) or (
        "details" in changes
        and (changes["details"] or {}).get("train_number")
        != (booking.details or {}).get("train_number")
    )
    for name, value in changes.items():
        setattr(booking, name, value)
    if train_changed:
        await reset_status(db, booking.id)
    if "type" in changes and new_type not in LODGING_BOOKING_TYPES:
        await unlink_booking(db, access.trip.id, booking.id)
    if new_travellers is not None and set(new_travellers) != set(booking.traveller_ids):
        # Touch the row so the version bumps even when only the travellers changed.
        booking.updated_at = func.now()
        await _write_travellers(db, booking, new_travellers)
    await db.commit()
    await db.refresh(booking)
    return BookingOut.from_model(booking)


async def delete_booking(db: AsyncSession, access: TripAccess, booking_id: uuid.UUID) -> None:
    """Soft delete (sync clients need the tombstone); booking_attachment_purge removes the file."""
    # Trip lock first: this also writes lodging rows, and lodging writers lock the trip first.
    await lock_trip(db, access.trip.id)
    booking = await get_booking(db, access.trip.id, booking_id, lock=True)
    booking.deleted_at = datetime.now(UTC)
    await unlink_booking(db, access.trip.id, booking.id)
    await db.commit()


# --- attachments ---


_SIGNATURES: tuple[tuple[str, bytes], ...] = (
    ("application/pdf", b"%PDF-"),
    ("image/png", b"\x89PNG\r\n\x1a\n"),
    ("image/jpeg", b"\xff\xd8\xff"),
)


@dataclass(frozen=True)
class StoredAttachment:
    data: bytes
    content_type: str


PKPASS = "application/vnd.apple.pkpass"
_ICS_HEAD = re.compile(rb"\A(?:\xef\xbb\xbf)?\s*BEGIN:VCALENDAR", re.IGNORECASE)


def sniff(data: bytes) -> str | None:
    """The real type from the content (PDF, PNG, JPEG, WebP, Wallet pass, calendar); declared
    types and names are ignored. The one list of types for attachments and file imports."""
    for content_type, signature in _SIGNATURES:
        if data.startswith(signature):
            return content_type
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data.startswith(b"PK\x03\x04") and is_pkpass(data):
        return PKPASS
    if _ICS_HEAD.match(data[:64]):
        return "text/calendar"
    return None


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Attachment not found")


def _context(booking_id: uuid.UUID, key: str) -> bytes:
    """Binds a blob to its booking and storage key: a swapped file fails authentication."""
    return f"booking:{booking_id}:{key}".encode()


async def _discard(storage: FileStorage, key: str) -> None:
    try:
        await storage.delete(key)
    except (InvalidStorageKey, OSError) as exc:
        # The orphan sweep (jobs/storage_orphan_sweep) removes the unreferenced blob later.
        logger.warning("attachment blob delete failed: %s", type(exc).__name__)


async def set_attachment(
    db: AsyncSession,
    storage: FileStorage,
    access: TripAccess,
    booking_id: uuid.UUID,
    data: bytes,
    declared_type: str,
    *,
    max_bytes: int,
    quota_bytes: int,
) -> BookingOut:
    """Seal and store the file, point the booking at it, then delete the file it replaces. The
    file counts against the uploader's storage quota (a replaced file of theirs is not counted)."""
    booking = await get_booking(db, access.trip.id, booking_id, lock=True)
    declared = declared_type.split(";", 1)[0].strip().lower()
    declared = _TYPE_ALIASES.get(declared, declared)
    generic = declared in ("", "application/octet-stream")
    if len(data) > max_bytes:
        await db.rollback()
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "File too large")
    if (real := sniff(data)) is None or (real != declared and not generic):
        await db.rollback()
        raise HTTPException(
            status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            "Only PDF, PNG, JPEG, WebP, Wallet pass and calendar files are allowed",
        )
    replaced = (
        booking.attachment_size or 0
        if booking.attachment_key is not None and booking.attachment_user_id == access.user.id
        else 0
    )
    try:
        await quota.ensure_room(db, access.user.id, quota_bytes, len(data), replacing=replaced)
    except HTTPException:
        await db.rollback()
        raise
    try:
        key = await storage.put_with(
            lambda k: get_cipher().encrypt_bytes(data, _context(booking_id, k))
        )
    except StorageError as exc:
        # Error text only: the chained OSError can name the blob path, so no traceback here.
        logger.warning("attachment blob write failed: %s", exc)
        await db.rollback()
        raise StorageUnavailable() from exc
    old_key = booking.attachment_key
    booking.attachment_key = key
    booking.attachment_size = len(data)
    booking.attachment_user_id = access.user.id
    booking.attachment_version += 1
    try:
        await db.commit()
    except BaseException:
        await db.rollback()
        await _discard(storage, key)
        raise
    if old_key is not None:
        await _discard(storage, old_key)
    await db.refresh(booking)
    return BookingOut.from_model(booking)


async def attach_copy(
    db: AsyncSession,
    storage: FileStorage,
    booking: Booking,
    user_id: uuid.UUID,
    data: bytes,
    *,
    quota_bytes: int,
    replacing: int = 0,
) -> str:
    """Give a just-created booking its own sealed copy of already sniffed bytes (an imported
    file), with `set_attachment` semantics but no commit: the caller commits and, if that fails,
    discards the returned key. 413 `storage_quota_exceeded` when the copy does not fit (the
    caller rolls back); `replacing` is a file of the user's that goes away with this change."""
    await quota.ensure_room(db, user_id, quota_bytes, len(data), replacing=replacing)
    try:
        key = await storage.put_with(
            lambda k: get_cipher().encrypt_bytes(data, _context(booking.id, k))
        )
    except StorageError as exc:
        logger.warning("attachment blob write failed: %s", exc)
        raise StorageUnavailable() from exc
    booking.attachment_key = key
    booking.attachment_size = len(data)
    booking.attachment_user_id = user_id
    booking.attachment_version += 1
    return key


async def discard_blob(storage: FileStorage, key: str) -> None:
    """Best-effort delete of an unreferenced attachment blob (the orphan sweep is the backstop)."""
    await _discard(storage, key)


async def clear_attachment(
    db: AsyncSession, storage: FileStorage, access: TripAccess, booking_id: uuid.UUID
) -> None:
    booking = await get_booking(db, access.trip.id, booking_id, lock=True)
    key = booking.attachment_key
    if key is None:
        await db.rollback()
        raise _not_found()
    booking.attachment_key = None
    booking.attachment_size = None
    booking.attachment_user_id = None
    booking.attachment_version += 1
    await db.commit()
    await _discard(storage, key)


async def read_attachment(
    db: AsyncSession, storage: FileStorage, access: TripAccess, booking_id: uuid.UUID
) -> StoredAttachment:
    booking = await get_booking(db, access.trip.id, booking_id)
    key = booking.attachment_key
    if key is None:
        raise _not_found()
    try:
        blob = await storage.get(key)
    except FileNotFoundError, InvalidStorageKey:
        raise _not_found() from None
    except OSError as exc:
        # Only the errno text is logged: the OSError can name the blob path.
        logger.warning("attachment blob read failed: %s", exc.strerror or "I/O error")
        raise StorageUnavailable() from exc
    try:
        data = get_cipher().decrypt_bytes(blob, _context(booking_id, key))
    except SecretDecryptionError:
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR, "Stored attachment could not be read"
        ) from None
    content_type = sniff(data)
    if content_type is None:
        raise _not_found()
    return StoredAttachment(data, content_type)


async def restore_booking(db: AsyncSession, access: TripAccess, booking_id: uuid.UUID) -> None:
    """Brings a soft-deleted booking back (flush only, the caller commits). Its stop link and
    lodging links were cleared by the delete and stay cleared. A live booking is left alone."""
    await lock_trip(db, access.trip.id)
    booking = await db.scalar(
        select(Booking)
        .where(Booking.id == booking_id, Booking.trip_id == access.trip.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if booking is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Booking not found")
    if booking.deleted_at is not None:
        booking.deleted_at = None
        await db.flush()
