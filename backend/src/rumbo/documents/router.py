import uuid
from collections.abc import AsyncGenerator
from datetime import date
from typing import Annotated, get_args

from fastapi import (
    APIRouter,
    Depends,
    HTTPException,
    Request,
    Response,
    status,
)
from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel, ValidationError
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import FormData, UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.common.storage import FileStorage
from rumbo.common.uploads import declared_length, enforce_upload_rate
from rumbo.config import Settings, get_settings
from rumbo.documents import quota, service
from rumbo.documents.schemas import DocumentKind, DocumentOut, DocumentUpdate, Title

# Slack on top of the file limit for the multipart envelope (boundaries, form fields).
_MULTIPART_OVERHEAD = 64 * 1024


def _too_large() -> HTTPException:
    return HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "Request body is too large")


class _UploadFields(BaseModel):
    kind: DocumentKind
    title: Title
    expires_on: date | None = None
    trip_id: uuid.UUID | None = None


_UPLOAD_BODY: dict[str, object] = {
    "requestBody": {
        "required": True,
        "content": {
            "multipart/form-data": {
                "schema": {
                    "type": "object",
                    "required": ["file", "kind", "title"],
                    "properties": {
                        "file": {"type": "string", "format": "binary"},
                        "kind": {"type": "string", "enum": list(get_args(DocumentKind))},
                        "title": {
                            "type": "string",
                            **{
                                k: v
                                for k, v in _UploadFields.model_json_schema()["properties"][
                                    "title"
                                ].items()
                                if k in ("minLength", "maxLength")
                            },
                        },
                        "expires_on": {"type": "string", "format": "date"},
                        "trip_id": {"type": "string", "format": "uuid"},
                    },
                }
            }
        },
    }
}


router = APIRouter(prefix="/documents", tags=["documents"])

Db = Annotated[AsyncSession, Depends(get_session)]
CurrentUser = Annotated[User, Depends(current_user)]
_CHUNK = 64 * 1024


def get_storage(settings: Annotated[Settings, Depends(get_settings)]) -> FileStorage:
    return FileStorage(settings.storage_dir)


Storage = Annotated[FileStorage, Depends(get_storage)]


async def _read_limited(file: UploadFile, limit: int) -> bytes:
    chunks: list[bytes] = []
    total = 0
    while chunk := await file.read(_CHUNK):
        total += len(chunk)
        if total > limit:
            raise HTTPException(
                status.HTTP_413_CONTENT_TOO_LARGE, f"File is larger than {limit} bytes"
            )
        chunks.append(chunk)
    return b"".join(chunks)


@router.get("")
async def list_documents(
    user: CurrentUser, db: Db, trip_id: uuid.UUID | None = None
) -> list[DocumentOut]:
    docs = await service.list_documents(db, user, trip_id)
    return [DocumentOut.model_validate(d) for d in docs]


def _parse_fields(form: FormData) -> _UploadFields:
    raw = {k: v for k, v in form.items() if isinstance(v, str) and v != ""}
    try:
        return _UploadFields.model_validate(raw)
    except ValidationError as exc:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            jsonable_encoder(
                exc.errors(include_url=False, include_context=False, include_input=False)
            ),
        ) from None


@router.post("", status_code=status.HTTP_201_CREATED, openapi_extra=_UPLOAD_BODY)
async def upload_document(
    request: Request,
    user: CurrentUser,
    db: Db,
    storage: Storage,
    settings: Annotated[Settings, Depends(get_settings)],
) -> DocumentOut:
    # Session and CSRF ran above without touching the body, so an unauthenticated client never
    # makes the server read or spool it. The size cap is enforced as the body streams in.
    enforce_upload_rate(request, user.id, "document_upload_limiter", settings.upload_rate_limit)
    quota_bytes = settings.user_storage_quota_bytes
    await quota.ensure_room(db, user.id, quota_bytes)
    max_body = settings.document_max_bytes + _MULTIPART_OVERHEAD
    declared = declared_length(request)
    if declared is not None and declared > max_body:
        raise _too_large()
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Expected a multipart form")
    # Release the pooled DB connection while the (slow) client upload is read.
    await db.commit()

    async def capped() -> AsyncGenerator[bytes]:
        total = 0
        async for chunk in request.stream():
            total += len(chunk)
            if total > max_body:
                raise _too_large()
            yield chunk

    try:
        form = await MultiPartParser(request.headers, capped(), max_files=1, max_fields=5).parse()
    except MultiPartException:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "Invalid multipart form"
        ) from None
    try:
        fields = _parse_fields(form)
        file = form.get("file")
        if not isinstance(file, UploadFile):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "file: field required")
        data = await _read_limited(file, settings.document_max_bytes)
    finally:
        await form.close()
    await quota.ensure_room(db, user.id, quota_bytes, len(data))
    meta = service.sniff(data)
    if meta is None:
        raise HTTPException(
            status.HTTP_415_UNSUPPORTED_MEDIA_TYPE, "Only PDF, JPEG, PNG and HEIC are accepted"
        )
    doc = await service.create_document(
        db,
        storage,
        user,
        data=data,
        meta=meta,
        kind=fields.kind,
        title=fields.title,
        expires_on=fields.expires_on,
        trip_id=fields.trip_id,
    )
    return DocumentOut.model_validate(doc)


@router.get("/{document_id}")
async def get_document(document_id: uuid.UUID, user: CurrentUser, db: Db) -> DocumentOut:
    return DocumentOut.model_validate(await service.get_document(db, user, document_id))


@router.get("/{document_id}/file")
async def download_document(
    document_id: uuid.UUID, user: CurrentUser, db: Db, storage: Storage
) -> Response:
    doc = await service.get_document(db, user, document_id)
    data = await service.read_file(storage, doc)
    filename = f"document.{service.extension_for(doc.content_type)}"
    return Response(
        content=data,
        media_type=doc.content_type,
        headers={
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )


@router.patch("/{document_id}")
async def update_document(
    document_id: uuid.UUID, body: DocumentUpdate, user: CurrentUser, db: Db
) -> DocumentOut:
    doc = await service.get_document(db, user, document_id)
    return DocumentOut.model_validate(await service.update_document(db, user, doc, body))


@router.delete("/{document_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_document(
    document_id: uuid.UUID, user: CurrentUser, db: Db, storage: Storage
) -> Response:
    doc = await service.get_document(db, user, document_id)
    await service.delete_document(db, storage, doc)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
