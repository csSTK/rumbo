import uuid
from collections.abc import AsyncGenerator
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from rumbo.bookings import service
from rumbo.bookings.schemas import BookingCreate, BookingOut, BookingUpdate
from rumbo.budget import service as budget_service
from rumbo.budget.fx import get_rate_source
from rumbo.budget.schemas import ExpenseOut
from rumbo.common.db import get_session
from rumbo.common.storage import FileStorage
from rumbo.common.uploads import declared_length, enforce_upload_rate
from rumbo.config import Settings, get_settings
from rumbo.documents import quota
from rumbo.integrations.fx import RateSource
from rumbo.trips.access import TripAccess, get_trip_access, require_trip_role
from rumbo.trips.models import TripMember

router = APIRouter(prefix="/trips/{trip_id}/bookings", tags=["bookings"])

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]
_CHUNK = 64 * 1024


def get_storage(settings: Annotated[Settings, Depends(get_settings)]) -> FileStorage:
    return FileStorage(settings.storage_dir)


Storage = Annotated[FileStorage, Depends(get_storage)]
AppSettings = Annotated[Settings, Depends(get_settings)]

_EXTENSIONS = {
    "application/pdf": "pdf",
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "application/vnd.apple.pkpass": "pkpass",
    "text/calendar": "ics",
}
_DOWNLOADED = {"application/pdf", "application/vnd.apple.pkpass", "text/calendar"}
# Multipart framing around the file; a larger declared body is refused before it is read.
_MULTIPART_SLACK = 64 * 1024
_UPLOAD_BODY: dict[str, object] = {
    "requestBody": {
        "required": True,
        "content": {
            "multipart/form-data": {
                "schema": {
                    "type": "object",
                    "required": ["file"],
                    "properties": {"file": {"type": "string", "format": "binary"}},
                }
            }
        },
    }
}


@router.get("")
async def list_bookings(trip_id: uuid.UUID, access: AnyMember, db: Db) -> list[BookingOut]:
    return await service.list_bookings(db, access.trip.id)


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_booking(
    trip_id: uuid.UUID, body: BookingCreate, access: Editor, db: Db
) -> BookingOut:
    return await service.create_booking(db, access, body)


@router.get("/{booking_id}")
async def get_booking(
    trip_id: uuid.UUID, booking_id: uuid.UUID, access: AnyMember, db: Db
) -> BookingOut:
    return await service.read_booking(db, access.trip.id, booking_id)


@router.post("/{booking_id}/expense", status_code=status.HTTP_201_CREATED)
async def create_booking_expense(
    trip_id: uuid.UUID,
    booking_id: uuid.UUID,
    access: Editor,
    db: Db,
    rates: Annotated[RateSource, Depends(get_rate_source)],
) -> ExpenseOut:
    return await budget_service.create_expense_from_booking(db, access, booking_id, rates)


@router.patch("/{booking_id}")
async def update_booking(
    trip_id: uuid.UUID, booking_id: uuid.UUID, body: BookingUpdate, access: Editor, db: Db
) -> BookingOut:
    return await service.update_booking(db, access, booking_id, body)


@router.delete("/{booking_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_booking(
    trip_id: uuid.UUID, booking_id: uuid.UUID, access: Editor, db: Db
) -> Response:
    await service.delete_booking(db, access, booking_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{booking_id}/attachment", openapi_extra=_UPLOAD_BODY)
async def upload_attachment(
    trip_id: uuid.UUID,
    booking_id: uuid.UUID,
    request: Request,
    access: Editor,
    db: Db,
    storage: Storage,
    settings: AppSettings,
) -> BookingOut:
    # Membership, role and the booking are checked before any of the body is read, and the body
    # is counted as it streams in (a missing or dishonest Content-Length cannot bypass the cap).
    enforce_upload_rate(
        request, access.user.id, "attachment_upload_limiter", settings.upload_rate_limit
    )
    await service.get_booking(db, access.trip.id, booking_id)
    await quota.ensure_room(db, access.user.id, settings.user_storage_quota_bytes)
    # Release the pooled connection: the body may take a while to arrive from a slow client.
    # The session starts a fresh short transaction when the file is stored.
    await db.commit()
    max_body = settings.document_max_bytes + _MULTIPART_SLACK
    declared = declared_length(request)
    if declared is not None and declared > max_body:
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "File too large")
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Expected a multipart form")

    async def capped() -> AsyncGenerator[bytes]:
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > max_body:
                raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "File too large")
            yield chunk

    try:
        form = await MultiPartParser(request.headers, capped(), max_files=1, max_fields=5).parse()
    except MultiPartException:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "Invalid multipart form"
        ) from None
    try:
        file = form.get("file")
        if not isinstance(file, UploadFile):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "file: field required")
        data = await _read_limited(file, settings.document_max_bytes)
        # Second short transaction: membership and role may have changed while the body streamed
        # (set_attachment re-checks that the booking still exists, under a row lock).
        # The Editor dependency left these rows in the identity map (expire_on_commit=False), so
        # expire them to make the re-check read the database again.
        user = access.user
        trip_id = access.trip.id
        member = await db.get(TripMember, (trip_id, user.id))
        if member is not None:
            db.expire(member)
        db.expire(access.trip)
        access = await get_trip_access(db, user, trip_id, "editor")
        return await service.set_attachment(
            db,
            storage,
            access,
            booking_id,
            data,
            file.content_type or "",
            max_bytes=settings.document_max_bytes,
            quota_bytes=settings.user_storage_quota_bytes,
        )
    finally:
        await form.close()


async def _read_limited(file: UploadFile, limit: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while chunk := await file.read(_CHUNK):
        total += len(chunk)
        if total > limit:
            raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "File too large")
        chunks.append(chunk)
    return b"".join(chunks)


@router.get("/{booking_id}/attachment")
async def download_attachment(
    trip_id: uuid.UUID, booking_id: uuid.UUID, access: AnyMember, db: Db, storage: Storage
) -> Response:
    opened = await service.read_attachment(db, storage, access, booking_id)
    # Disposition and names are server-chosen: the stored name is never user input.
    kind = "attachment" if opened.content_type in _DOWNLOADED else "inline"
    extension = _EXTENSIONS[opened.content_type]
    return Response(
        opened.data,
        media_type=opened.content_type,
        headers={
            "Content-Disposition": f'{kind}; filename="booking-{booking_id}.{extension}"',
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
            "Cache-Control": "private, no-cache",
        },
    )


@router.delete("/{booking_id}/attachment", status_code=status.HTTP_204_NO_CONTENT)
async def delete_attachment(
    trip_id: uuid.UUID, booking_id: uuid.UUID, access: Editor, db: Db, storage: Storage
) -> Response:
    await service.clear_attachment(db, storage, access, booking_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
