import uuid
from collections.abc import AsyncGenerator, AsyncIterator
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import StreamingResponse
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask
from starlette.concurrency import iterate_in_threadpool
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from rumbo.bookings import service
from rumbo.bookings.schemas import BookingCreate, BookingOut, BookingUpdate
from rumbo.common.db import get_session
from rumbo.common.storage import MAX_FILE_BYTES, FileStorage, OpenedFile, get_storage
from rumbo.trips.access import TripAccess, require_trip_role

router = APIRouter(prefix="/trips/{trip_id}/bookings", tags=["bookings"])

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]
Storage = Annotated[FileStorage, Depends(get_storage)]

_EXTENSIONS = {"application/pdf": "pdf", "image/png": "png", "image/jpeg": "jpg"}
# Multipart framing around the file; a larger declared body is refused before it is read.
_MULTIPART_SLACK = 64 * 1024
_MAX_BODY = MAX_FILE_BYTES + _MULTIPART_SLACK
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
) -> BookingOut:
    # Membership, role and the booking are checked before any of the body is read, and the body
    # is counted as it streams in (a missing or dishonest Content-Length cannot bypass the cap).
    await service.get_booking(db, access.trip.id, booking_id)
    declared = request.headers.get("content-length", "")
    if declared.isdigit() and int(declared) > _MAX_BODY:
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "File too large")
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Expected a multipart form")

    async def capped() -> AsyncGenerator[bytes]:
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > _MAX_BODY:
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
        return await service.set_attachment(
            db, storage, access, booking_id, file.file, file.content_type or ""
        )
    finally:
        await form.close()


async def _stream(opened: OpenedFile) -> AsyncIterator[bytes]:
    try:
        async for chunk in iterate_in_threadpool(service.iter_file(opened)):
            yield chunk
    finally:
        opened.close()


@router.get("/{booking_id}/attachment")
async def download_attachment(
    trip_id: uuid.UUID, booking_id: uuid.UUID, access: AnyMember, db: Db, storage: Storage
) -> StreamingResponse:
    opened = await service.open_attachment(db, storage, access, booking_id)
    # Disposition and names are server-chosen: the stored name is never user input.
    kind = "attachment" if opened.content_type == "application/pdf" else "inline"
    extension = _EXTENSIONS[opened.content_type]
    return StreamingResponse(
        _stream(opened),
        media_type=opened.content_type,
        background=BackgroundTask(opened.close),
        headers={
            "Content-Length": str(opened.size),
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
