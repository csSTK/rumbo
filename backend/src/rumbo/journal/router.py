"""Journal routes under a trip. Photos: upload (editor), list, file and thumbnail (any member),
caption and delete (uploader or owner). GPX track: upload/replace (editor), read as GeoJSON."""

import uuid
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from rumbo.common.db import get_session
from rumbo.common.errors import CodedHTTPException
from rumbo.common.ratelimit import RateLimiter
from rumbo.common.storage import FileStorage
from rumbo.common.uploads import declared_length
from rumbo.config import Settings, get_settings
from rumbo.documents import quota
from rumbo.journal import photos as service
from rumbo.journal import tracks
from rumbo.journal.schemas import PhotoOut, PhotoUpdate, TrackDaysOut, TrackOut
from rumbo.trips.access import TripAccess, get_trip_access, require_trip_role
from rumbo.trips.models import TripMember

router = APIRouter(prefix="/trips/{trip_id}", tags=["journal"])

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]
_CHUNK = 64 * 1024
_MULTIPART_SLACK = 64 * 1024
USER_HEADER = "X-Rumbo-User"
_UPLOAD_LIMIT = 30
_UPLOAD_WINDOW_SECONDS = 60.0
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


def get_storage(settings: Annotated[Settings, Depends(get_settings)]) -> FileStorage:
    return FileStorage(settings.storage_dir)


Storage = Annotated[FileStorage, Depends(get_storage)]
AppSettings = Annotated[Settings, Depends(get_settings)]


def _rate_limit(request: Request, user_id: uuid.UUID, name: str = "photo_upload_limiter") -> None:
    state = request.app.state
    if not hasattr(state, name):
        setattr(state, name, RateLimiter(_UPLOAD_LIMIT, _UPLOAD_WINDOW_SECONDS))
    if not getattr(state, name).allow(str(user_id)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many uploads, try again later",
            headers={"Retry-After": str(int(_UPLOAD_WINDOW_SECONDS))},
        )


def _require_upload_user(request: Request, user_id: uuid.UUID) -> None:
    """Refuses an upload queued for another user than the session's (409 `upload_user_mismatch`).

    The client names its user in `X-Rumbo-User`: another tab may have signed in as somebody else
    while a queued file was still waiting, and the file must not go out under that session.
    A missing header (older clients) is accepted. Runs before the body is read."""
    named = request.headers.get(USER_HEADER)
    if named is None:
        return
    try:
        same = uuid.UUID(named.strip()) == user_id
    except ValueError:
        same = False
    if not same:
        raise CodedHTTPException(
            status.HTTP_409_CONFLICT,
            "upload_user_mismatch",
            "The upload was queued for another user",
        )


@router.get("/days/{day_id}/photos")
async def list_photos(
    trip_id: uuid.UUID, day_id: uuid.UUID, access: AnyMember, db: Db
) -> list[PhotoOut]:
    rows = await service.list_photos(db, access.trip.id, day_id)
    return [PhotoOut.model_validate(r) for r in rows]


async def _read_limited(file: UploadFile, limit: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while chunk := await file.read(_CHUNK):
        total += len(chunk)
        if total > limit:
            raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "File too large")
        chunks.append(chunk)
    return b"".join(chunks)


@dataclass
class _Upload:
    data: bytes
    content_type: str
    access: TripAccess


@asynccontextmanager
async def _received_upload(
    request: Request, db: AsyncSession, access: TripAccess, limit: int
) -> AsyncGenerator[_Upload]:
    """Stream one multipart `file` field with a byte cap, then re-check editor access.

    The cap counts the body as it streams in (a missing or dishonest Content-Length cannot
    bypass it). Membership and role may change while the body streams, so access is read again
    from the database afterwards. The parsed form is closed on exit."""
    max_body = limit + _MULTIPART_SLACK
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
        data = await _read_limited(file, limit)
        # The identity map still holds the rows from the dependency: expire them first.
        user = access.user
        trip = access.trip.id
        member = await db.get(TripMember, (trip, user.id))
        if member is not None:
            db.expire(member)
        db.expire(access.trip)
        fresh = await get_trip_access(db, user, trip, "editor")
        yield _Upload(data, file.content_type or "", fresh)
    finally:
        await form.close()


@router.post(
    "/days/{day_id}/photos", status_code=status.HTTP_201_CREATED, openapi_extra=_UPLOAD_BODY
)
async def upload_photo(
    trip_id: uuid.UUID,
    day_id: uuid.UUID,
    request: Request,
    access: Editor,
    db: Db,
    storage: Storage,
    settings: AppSettings,
) -> PhotoOut:
    # Membership, role and the day are checked before any of the body is read, and the body is
    # counted as it streams in (a missing or dishonest Content-Length cannot bypass the cap).
    _require_upload_user(request, access.user.id)
    _rate_limit(request, access.user.id)
    await service.get_day(db, access.trip.id, day_id)
    await quota.ensure_room(db, access.user.id, settings.user_storage_quota_bytes)
    # Release the pooled connection while a slow client sends the body.
    await db.commit()
    async with _received_upload(request, db, access, settings.photo_max_bytes) as upload:
        photo = await service.add_photo(
            db,
            storage,
            upload.access,
            day_id,
            upload.data,
            upload.content_type,
            max_bytes=settings.photo_max_bytes,
            quota_bytes=settings.user_storage_quota_bytes,
            image_concurrency=settings.image_concurrency,
        )
        return PhotoOut.model_validate(photo)


def _image_response(opened: service.StoredPhoto, photo_id: uuid.UUID, name: str) -> Response:
    extension = opened.content_type.split("/", 1)[1].replace("jpeg", "jpg")
    return Response(
        opened.data,
        media_type=opened.content_type,
        headers={
            "Content-Disposition": f'inline; filename="{name}-{photo_id}.{extension}"',
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
            "Cache-Control": "private, no-cache",
        },
    )


@router.get("/photos/{photo_id}/file")
async def download_photo(
    trip_id: uuid.UUID, photo_id: uuid.UUID, access: AnyMember, db: Db, storage: Storage
) -> Response:
    opened = await service.read_photo(db, storage, access, photo_id, thumb=False)
    return _image_response(opened, photo_id, "photo")


@router.get("/photos/{photo_id}/thumb")
async def download_thumb(
    trip_id: uuid.UUID, photo_id: uuid.UUID, access: AnyMember, db: Db, storage: Storage
) -> Response:
    opened = await service.read_photo(db, storage, access, photo_id, thumb=True)
    return _image_response(opened, photo_id, "thumb")


@router.patch("/photos/{photo_id}")
async def update_photo(
    trip_id: uuid.UUID, photo_id: uuid.UUID, body: PhotoUpdate, access: Editor, db: Db
) -> PhotoOut:
    photo = await service.set_caption(db, access, photo_id, body.caption)
    return PhotoOut.model_validate(photo)


@router.delete("/photos/{photo_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_photo(
    trip_id: uuid.UUID, photo_id: uuid.UUID, access: Editor, db: Db, storage: Storage
) -> Response:
    await service.delete_photo(db, storage, access, photo_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/track-days")
async def get_track_days(trip_id: uuid.UUID, access: AnyMember, db: Db) -> TrackDaysOut:
    """The days with an imported track, so clients only request tracks that exist."""
    return TrackDaysOut(day_ids=await tracks.track_day_ids(db, access.trip.id))


@router.get("/days/{day_id}/track")
async def get_day_track(
    trip_id: uuid.UUID, day_id: uuid.UUID, access: AnyMember, db: Db
) -> TrackOut:
    """404 when the day has no imported track."""
    return TrackOut.from_track(await tracks.get_track(db, access.trip.id, day_id))


@router.post(
    "/days/{day_id}/track", status_code=status.HTTP_201_CREATED, openapi_extra=_UPLOAD_BODY
)
async def upload_track(
    trip_id: uuid.UUID,
    day_id: uuid.UUID,
    request: Request,
    response: Response,
    access: Editor,
    db: Db,
    settings: AppSettings,
) -> TrackOut:
    """Import a GPX file as the day's track (201), or replace the existing one (200)."""
    # Same order as the photo upload: role and day first, then a body counted as it streams.
    _require_upload_user(request, access.user.id)
    _rate_limit(request, access.user.id, "track_upload_limiter")
    await service.get_day(db, access.trip.id, day_id)
    await db.commit()
    async with _received_upload(request, db, access, settings.gpx_max_bytes) as upload:
        saved = await tracks.save_track(db, upload.access, day_id, upload.data)
        if not saved.created:
            response.status_code = status.HTTP_200_OK
        return TrackOut.from_track(saved.track)
