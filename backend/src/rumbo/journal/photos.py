"""Journal photos: validation, EXIF stripping, thumbnails, encrypted storage and access rules.

The upload is decoded and re-encoded with Pillow, so the stored file carries no metadata (GPS,
camera, orientation tag) and is a real image of the sniffed type. `taken_at` is read from the EXIF
DateTimeOriginal before it is dropped. Both the photo and its thumbnail are sealed with the
master key like booking attachments, bound to the photo's day and their storage key.
"""

import io
import logging
import math
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta, timezone

from fastapi import HTTPException, status
from PIL import Image, ImageOps, UnidentifiedImageError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.crypto import SecretDecryptionError, get_cipher
from rumbo.common.errors import StorageUnavailable
from rumbo.common.image_slots import run_bounded
from rumbo.common.storage import FileStorage, InvalidStorageKey, StorageError
from rumbo.documents import quota
from rumbo.journal.models import JournalPhoto
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day

logger = logging.getLogger(__name__)

# Decoding needs about 4 bytes per pixel (more with the transposed copy), so this bounds the memory
# of one upload at roughly 100-200 MB.
MAX_PIXELS = 25_000_000
MAX_SIDE = 2560
THUMB_SIZE = 400
THUMB_TYPE = "image/webp"
_FORMATS = {"JPEG": "image/jpeg", "PNG": "image/png", "WEBP": "image/webp"}
_EXIF_IFD, _DATETIME_ORIGINAL, _OFFSET_ORIGINAL = 0x8769, 0x9003, 0x9011


@dataclass(frozen=True)
class Processed:
    content_type: str
    photo: bytes
    thumb: bytes
    width: int
    height: int
    taken_at: datetime | None


@dataclass(frozen=True)
class StoredPhoto:
    data: bytes
    content_type: str


def _unsupported() -> HTTPException:
    return HTTPException(
        status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, "Only JPEG, PNG and WebP images are allowed"
    )


def _too_large() -> HTTPException:
    return HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "Image dimensions too large")


def _taken_at(img: Image.Image) -> datetime | None:
    try:
        ifd = img.getexif().get_ifd(_EXIF_IFD)
        raw = ifd.get(_DATETIME_ORIGINAL)
        if not isinstance(raw, str):
            return None
        taken = datetime.strptime(raw.strip(), "%Y:%m:%d %H:%M:%S")
        offset = ifd.get(_OFFSET_ORIGINAL)
        if isinstance(offset, str) and len(offset) == 6 and offset[3] == ":":
            sign = -1 if offset[0] == "-" else 1
            delta = timedelta(hours=int(offset[1:3]), minutes=int(offset[4:6]))
            return taken.replace(tzinfo=timezone(sign * delta))
        return taken.replace(tzinfo=UTC)  # camera local time without a zone: read as UTC
    except ValueError, TypeError, OSError, SyntaxError:
        return None


def _encode(img: Image.Image, fmt: str) -> bytes:
    buf = io.BytesIO()
    if fmt == "JPEG":
        img.convert("RGB").save(buf, "JPEG", quality=88, optimize=True)
    elif fmt == "PNG":
        img.save(buf, "PNG", optimize=True)
    else:
        img.save(buf, "WEBP", quality=85)
    return buf.getvalue()


def _draft(img: Image.Image) -> None:
    """Let the JPEG decoder scale down by 2, 4 or 8 while decoding when the result would be
    shrunk to MAX_SIDE anyway: far less memory and time for big camera photos. Must run before
    `load()`; the decoder never goes below the requested size, so quality is unchanged."""
    ratio = MAX_SIDE / max(img.size)
    if ratio < 1:
        img.draft(
            img.mode, (max(1, math.ceil(img.width * ratio)), max(1, math.ceil(img.height * ratio)))
        )


async def process_image_bounded(data: bytes, declared_type: str, concurrency: int) -> Processed:
    """`process_image` in a worker thread, at most `concurrency` image decodes at a time in this
    process (shared with file imports, see `common/image_slots.py`)."""
    return await run_bounded(concurrency, process_image, data, declared_type)


def process_image(data: bytes, declared_type: str) -> Processed:
    """Decode, validate and re-encode. Raises HTTPException 415 (not a supported image or the
    declared type disagrees) or 413 (too many pixels)."""
    Image.MAX_IMAGE_PIXELS = MAX_PIXELS
    try:
        with Image.open(io.BytesIO(data)) as probe:
            fmt = probe.format or ""
            if fmt == "MPO":  # multi-picture JPEG: first frame only, stored as a plain JPEG
                fmt = "JPEG"
                probe.seek(0)
            content_type = _FORMATS.get(fmt)
            if content_type is None or content_type != declared_type:
                raise _unsupported()
            if probe.width * probe.height > MAX_PIXELS:
                raise _too_large()
            taken_at = _taken_at(probe)
            if fmt == "JPEG":
                _draft(probe)
            probe.load()
            img = ImageOps.exif_transpose(probe)
            img.load()
    except HTTPException:
        raise
    except Image.DecompressionBombError:
        raise _too_large() from None
    except UnidentifiedImageError, OSError, ValueError, SyntaxError, EOFError:
        raise _unsupported() from None
    if img.mode not in ("RGB", "RGBA", "L", "LA"):
        img = img.convert("RGBA" if "A" in img.getbands() or "transparency" in img.info else "RGB")
    if max(img.size) > MAX_SIDE:
        img.thumbnail((MAX_SIDE, MAX_SIDE), Image.Resampling.LANCZOS)  # keeps aspect, no upscale
    photo = _encode(img, fmt)
    thumb_img = img.copy()
    thumb_img.thumbnail((THUMB_SIZE, THUMB_SIZE))
    if thumb_img.mode not in ("RGB", "RGBA"):
        thumb_img = thumb_img.convert("RGBA" if "A" in thumb_img.getbands() else "RGB")
    return Processed(
        content_type=content_type,
        photo=photo,
        thumb=_encode(thumb_img, "WEBP"),
        width=img.width,
        height=img.height,
        taken_at=taken_at,
    )


def _context(kind: str, day_id: uuid.UUID, key: str) -> bytes:
    """Binds a blob to its day, kind (photo or thumb) and storage key."""
    return f"journal-{kind}:{day_id}:{key}".encode()


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Photo not found")


async def _discard(storage: FileStorage, key: str) -> None:
    try:
        await storage.delete(key)
    except (InvalidStorageKey, OSError) as exc:
        # The orphan sweep (jobs/storage_orphan_sweep) removes the unreferenced blob later.
        logger.warning("photo blob delete failed: %s", type(exc).__name__)


async def get_day(db: AsyncSession, trip_id: uuid.UUID, day_id: uuid.UUID) -> Day:
    day = await db.scalar(
        select(Day).where(Day.id == day_id, Day.trip_id == trip_id, Day.deleted_at.is_(None))
    )
    if day is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")
    return day


async def get_photo(
    db: AsyncSession, trip_id: uuid.UUID, photo_id: uuid.UUID, *, lock: bool = False
) -> JournalPhoto:
    """The photo, only when its day belongs to the trip (and is not deleted)."""
    stmt = (
        select(JournalPhoto)
        .join(Day, Day.id == JournalPhoto.day_id)
        .where(JournalPhoto.id == photo_id, Day.trip_id == trip_id, Day.deleted_at.is_(None))
    )
    if lock:
        stmt = stmt.with_for_update(of=JournalPhoto)
    photo = await db.scalar(stmt)
    if photo is None:
        raise _not_found()
    return photo


async def lock_live_day(db: AsyncSession, trip_id: uuid.UUID, day_id: uuid.UUID) -> None:
    """Locks the day row and refuses (404) when it was deleted since the first check. Day deletes
    update this same row, so a delete in flight finishes first and one that follows waits for the
    commit of the insert."""
    locked = await db.scalar(
        select(Day.id)
        .where(Day.id == day_id, Day.trip_id == trip_id, Day.deleted_at.is_(None))
        .with_for_update()
    )
    if locked is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Day not found")


async def list_photos(
    db: AsyncSession, trip_id: uuid.UUID, day_id: uuid.UUID
) -> list[JournalPhoto]:
    await get_day(db, trip_id, day_id)
    rows = await db.scalars(
        select(JournalPhoto)
        .where(JournalPhoto.day_id == day_id)
        .order_by(
            JournalPhoto.taken_at.asc().nulls_last(),
            JournalPhoto.created_at.asc(),
            JournalPhoto.id.asc(),
        )
    )
    return list(rows)


async def add_photo(
    db: AsyncSession,
    storage: FileStorage,
    access: TripAccess,
    day_id: uuid.UUID,
    data: bytes,
    declared_type: str,
    *,
    max_bytes: int,
    quota_bytes: int,
    image_concurrency: int,
) -> JournalPhoto:
    day = await get_day(db, access.trip.id, day_id)
    declared = declared_type.split(";", 1)[0].strip().lower()
    declared = "image/jpeg" if declared == "image/jpg" else declared
    if len(data) > max_bytes:
        await db.rollback()
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "File too large")
    try:
        done = await process_image_bounded(data, declared, image_concurrency)
    except HTTPException:
        await db.rollback()
        raise
    try:
        await quota.ensure_room(db, access.user.id, quota_bytes, len(done.photo) + len(done.thumb))
    except HTTPException:
        await db.rollback()
        raise
    cipher = get_cipher()
    photo_key: str | None = None
    thumb_key: str | None = None
    try:
        photo_key = await storage.put_with(
            lambda k: cipher.encrypt_bytes(done.photo, _context("photo", day.id, k))
        )
        thumb_key = await storage.put_with(
            lambda k: cipher.encrypt_bytes(done.thumb, _context("thumb", day.id, k))
        )
    except StorageError as exc:
        logger.warning("photo blob write failed: %s", exc)
        await db.rollback()
        if photo_key is not None:
            await _discard(storage, photo_key)
        raise StorageUnavailable() from exc
    photo = JournalPhoto(
        day_id=day.id,
        uploader_user_id=access.user.id,
        storage_key=photo_key,
        thumb_key=thumb_key,
        width=done.width,
        height=done.height,
        taken_at=done.taken_at,
        content_type=done.content_type,
        size=len(done.photo) + len(done.thumb),
    )
    try:
        await lock_live_day(db, access.trip.id, day.id)
        db.add(photo)
        # Read back before the commit releases the day lock: a waiting day delete purges the row.
        await db.flush()
        await db.refresh(photo)
        await db.commit()
    except BaseException:
        await db.rollback()
        await _discard(storage, photo_key)
        await _discard(storage, thumb_key)
        raise
    return photo


def _require_owner_or_uploader(access: TripAccess, photo: JournalPhoto) -> None:
    if access.role != "owner" and photo.uploader_user_id != access.user.id:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Only the uploader or the owner may do this")


async def set_caption(
    db: AsyncSession, access: TripAccess, photo_id: uuid.UUID, caption: str | None
) -> JournalPhoto:
    photo = await get_photo(db, access.trip.id, photo_id, lock=True)
    _require_owner_or_uploader(access, photo)
    photo.caption = caption or None
    await db.flush()
    await db.refresh(photo)  # before the commit: a waiting delete may purge the row right after
    await db.commit()
    return photo


async def delete_photo(
    db: AsyncSession, storage: FileStorage, access: TripAccess, photo_id: uuid.UUID
) -> None:
    photo = await get_photo(db, access.trip.id, photo_id, lock=True)
    _require_owner_or_uploader(access, photo)
    keys = (photo.storage_key, photo.thumb_key)
    await db.delete(photo)
    await db.commit()
    for key in keys:
        await _discard(storage, key)


async def read_photo(
    db: AsyncSession,
    storage: FileStorage,
    access: TripAccess,
    photo_id: uuid.UUID,
    *,
    thumb: bool,
) -> StoredPhoto:
    photo = await get_photo(db, access.trip.id, photo_id)
    key = photo.thumb_key if thumb else photo.storage_key
    try:
        blob = await storage.get(key)
    except FileNotFoundError, InvalidStorageKey:
        raise _not_found() from None
    except OSError as exc:
        # Only the errno text is logged: the OSError can name the blob path.
        logger.warning("photo blob read failed: %s", exc.strerror or "I/O error")
        raise StorageUnavailable() from exc
    try:
        data = get_cipher().decrypt_bytes(
            blob, _context("thumb" if thumb else "photo", photo.day_id, key)
        )
    except SecretDecryptionError:
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR, "Stored photo could not be read"
        ) from None
    return StoredPhoto(data, THUMB_TYPE if thumb else photo.content_type)
