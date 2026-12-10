import uuid
from collections.abc import AsyncGenerator
from datetime import UTC, datetime
from typing import Annotated

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    HTTPException,
    Query,
    Request,
    Response,
    status,
)
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from rumbo.ai_settings.deps import AiAccess, require_ai
from rumbo.auth import service as auth_service
from rumbo.auth.models import User
from rumbo.bookings import extraction, inbox_service
from rumbo.bookings.inbound import inbound_storage
from rumbo.bookings.inbox import forwarding_address
from rumbo.bookings.inbox_schemas import (
    ConfirmDraftIn,
    ConfirmedBookingOut,
    InboundEmailOut,
    InboxStatus,
)
from rumbo.bookings.router import get_storage
from rumbo.bookings.schemas import InboxAddressOut
from rumbo.common.auth import current_user
from rumbo.common.db import get_session, get_sessionmaker
from rumbo.common.ratelimit import RateLimiter
from rumbo.common.storage import FileStorage
from rumbo.common.uploads import declared_length, enforce_upload_rate
from rumbo.config import Settings, get_settings
from rumbo.integrations.geocoding import Geocoder, get_geocoder

router = APIRouter(prefix="/inbox", tags=["bookings"])

Db = Annotated[AsyncSession, Depends(get_session)]
CurrentUser = Annotated[User, Depends(current_user)]


def get_inbound_storage(settings: Annotated[Settings, Depends(get_settings)]) -> FileStorage:
    return inbound_storage(settings)


def get_background_sessionmaker() -> async_sessionmaker[AsyncSession]:
    """The sessions the extraction run after the response uses (its own, not the request's)."""
    return get_sessionmaker()


@router.get("/address")
async def get_forwarding_address(
    _ai: Annotated[AiAccess, Depends(require_ai)],  # 403 AI_KEY_REQUIRED without a valid key
    user: Annotated[User, Depends(current_user)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> InboxAddressOut:
    return InboxAddressOut(
        address=forwarding_address(user.inbox_token, settings.imap_address),
    )


_ROTATE_LIMIT = 5
_ROTATE_WINDOW_SECONDS = 3600.0


@router.post("/address/rotate")
async def rotate_forwarding_address(
    request: Request,
    user: CurrentUser,
    db: Db,
    settings: Annotated[Settings, Depends(get_settings)],
) -> InboxAddressOut:
    """New inbox token: the old forwarding address stops working. Needs no AI key, so a leaked
    address can always be revoked. Returns the new address."""
    state = request.app.state
    if not hasattr(state, "inbox_rotate_limiter"):
        state.inbox_rotate_limiter = RateLimiter(_ROTATE_LIMIT, _ROTATE_WINDOW_SECONDS)
    limiter: RateLimiter = state.inbox_rotate_limiter
    forwarding_address("x", settings.imap_address)  # 503 before anything changes
    if not limiter.allow(str(user.id)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many address changes, try again later",
            headers={"Retry-After": str(int(_ROTATE_WINDOW_SECONDS))},
        )
    token = await auth_service.rotate_inbox_token(db, user.id)
    await db.commit()
    return InboxAddressOut(address=forwarding_address(token, settings.imap_address))


@router.get("/emails")
async def list_emails(
    user: CurrentUser,
    db: Db,
    status: Annotated[list[InboxStatus] | None, Query()] = None,
) -> list[InboundEmailOut]:
    """Open items by default (pending, needs_review, failed); `?status=` (repeatable) overrides."""
    return await inbox_service.list_emails(db, user, tuple(status) if status else None)


@router.get("/emails/{email_id}")
async def get_email(email_id: uuid.UUID, user: CurrentUser, db: Db) -> InboundEmailOut:
    return await inbox_service.get_email(db, user, email_id)


@router.post(
    "/emails/{email_id}/drafts/{index}/confirm",
    status_code=status.HTTP_201_CREATED,
    response_model=ConfirmedBookingOut,
)
async def confirm_draft(
    email_id: uuid.UUID,
    index: int,
    body: ConfirmDraftIn,
    user: CurrentUser,
    db: Db,
    storage: Annotated[FileStorage, Depends(get_storage)],
    inbound: Annotated[FileStorage, Depends(get_inbound_storage)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> ConfirmedBookingOut:
    return await inbox_service.confirm_draft(
        db, user, email_id, index, body, storage=storage, inbound=inbound, settings=settings
    )


@router.post("/emails/{email_id}/drafts/{index}/dismiss")
async def dismiss_draft(
    email_id: uuid.UUID,
    index: int,
    user: CurrentUser,
    db: Db,
    inbound: Annotated[FileStorage, Depends(get_inbound_storage)],
) -> InboundEmailOut:
    return await inbox_service.dismiss_draft(db, user, email_id, index, inbound)


@router.post("/emails/{email_id}/ignore")
async def ignore_email(
    email_id: uuid.UUID,
    user: CurrentUser,
    db: Db,
    inbound: Annotated[FileStorage, Depends(get_inbound_storage)],
) -> InboundEmailOut:
    return await inbox_service.ignore_email(db, user, email_id, inbound)


@router.post("/emails/{email_id}/retry")
async def retry_email(email_id: uuid.UUID, user: CurrentUser, db: Db) -> InboundEmailOut:
    return await inbox_service.retry_email(db, user, email_id)


# --- file import ----------------------------------------------------------------------------

_CHUNK = 64 * 1024
_MULTIPART_SLACK = 64 * 1024  # framing around the file and the trip_id field
_FILE_BODY: dict[str, object] = {
    "requestBody": {
        "required": True,
        "content": {
            "multipart/form-data": {
                "schema": {
                    "type": "object",
                    "required": ["file"],
                    "properties": {
                        "file": {"type": "string", "format": "binary"},
                        "trip_id": {"type": "string", "format": "uuid"},
                    },
                }
            }
        },
    }
}
_TOO_LARGE = "File too large"


async def _read_form_file(
    request: Request, limit: int
) -> tuple[bytes, str | None, uuid.UUID | None]:
    """The single `file` and optional `trip_id` of the multipart body; the size is counted while
    the body streams in, so a missing or dishonest Content-Length cannot bypass the cap."""
    max_body = limit + _MULTIPART_SLACK
    declared = declared_length(request)
    if declared is not None and declared > max_body:
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, _TOO_LARGE)
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Expected a multipart form")

    async def capped() -> AsyncGenerator[bytes]:
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > max_body:
                raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, _TOO_LARGE)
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
        chunks: list[bytes] = []
        total = 0
        while chunk := await file.read(_CHUNK):
            total += len(chunk)
            if total > limit:
                raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, _TOO_LARGE)
            chunks.append(chunk)
        raw_trip = form.get("trip_id")
        trip_id: uuid.UUID | None = None
        if isinstance(raw_trip, str) and raw_trip.strip():
            try:
                trip_id = uuid.UUID(raw_trip.strip())
            except ValueError:
                raise HTTPException(
                    status.HTTP_422_UNPROCESSABLE_CONTENT, "trip_id: not a valid id"
                ) from None
        return b"".join(chunks), file.filename, trip_id
    finally:
        await form.close()


@router.post("/files", status_code=status.HTTP_201_CREATED, openapi_extra=_FILE_BODY)
async def upload_file(
    request: Request,
    response: Response,
    background: BackgroundTasks,
    user: CurrentUser,
    db: Db,
    settings: Annotated[Settings, Depends(get_settings)],
    inbound: Annotated[FileStorage, Depends(get_inbound_storage)],
    sessionmaker: Annotated[async_sessionmaker[AsyncSession], Depends(get_background_sessionmaker)],
    geocoder: Annotated[Geocoder, Depends(get_geocoder)],
) -> InboundEmailOut:
    """Import one booking file (PDF, JPEG, PNG, WebP, .pkpass or .ics) for review. .pkpass and
    .ics are read right away (201, drafts without any AI key); a PDF or image needs the user's AI
    key and is extracted after the response (202, `pending`)."""
    enforce_upload_rate(request, user.id, "inbox_file_upload_limiter", settings.upload_rate_limit)
    # Release the pooled connection: the body may take a while to arrive from a slow client.
    await db.commit()
    data, file_name, trip_id = await _read_form_file(request, settings.document_max_bytes)
    now = datetime.now(UTC)
    row = await inbox_service.create_file_import(
        db, user, settings, inbound, data, file_name, trip_id, now
    )
    args = (sessionmaker, inbound, settings, geocoder, row.id, now)
    if row.file_content_type in inbox_service.AI_FILE_TYPES:
        response.status_code = status.HTTP_202_ACCEPTED
        background.add_task(extraction.extract_file, *args)
        return inbox_service.to_out(row)
    await extraction.extract_file(*args)  # .pkpass / .ics: parsed in the request, no LLM
    await db.refresh(row)
    return inbox_service.to_out(row)
