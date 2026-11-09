import uuid
from collections.abc import Callable, Coroutine
from datetime import date
from typing import Annotated, Any

from fastapi import (
    APIRouter,
    Depends,
    File,
    Form,
    HTTPException,
    Request,
    Response,
    UploadFile,
    status,
)
from fastapi.routing import APIRoute
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.types import Message

from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.common.storage import FileStorage
from rumbo.config import Settings, get_settings
from rumbo.documents import service
from rumbo.documents.schemas import DocumentKind, DocumentOut, DocumentUpdate, Title

# Slack on top of the file limit for the multipart envelope (boundaries, form fields).
_MULTIPART_OVERHEAD = 64 * 1024


def _too_large() -> HTTPException:
    return HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "Request body is too large")


class BodyLimitedRoute(APIRoute):
    """Caps the request body of POST routes before Starlette spools the multipart form: a
    declared Content-Length over the cap is rejected unread, and a streamed (chunked) body
    is aborted once it exceeds the cap."""

    def get_route_handler(self) -> Callable[[Request], Coroutine[Any, Any, Response]]:
        handler = super().get_route_handler()

        async def limited(request: Request) -> Response:
            if request.method != "POST":
                return await handler(request)
            get = request.app.dependency_overrides.get(get_settings, get_settings)
            cap = get().document_max_bytes + _MULTIPART_OVERHEAD
            declared = request.headers.get("content-length")
            if declared is not None and declared.isdigit() and int(declared) > cap:
                raise _too_large()
            received = 0
            receive = request.receive

            async def counting_receive() -> Message:
                nonlocal received
                message = await receive()
                if message["type"] == "http.request":
                    received += len(message.get("body", b""))
                    if received > cap:
                        raise _too_large()
                return message

            return await handler(Request(request.scope, counting_receive))

        return limited


router = APIRouter(prefix="/documents", tags=["documents"], route_class=BodyLimitedRoute)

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


@router.post("", status_code=status.HTTP_201_CREATED)
async def upload_document(
    user: CurrentUser,
    db: Db,
    storage: Storage,
    settings: Annotated[Settings, Depends(get_settings)],
    file: Annotated[UploadFile, File()],
    kind: Annotated[DocumentKind, Form()],
    title: Annotated[Title, Form()],
    expires_on: Annotated[date | None, Form()] = None,
    trip_id: Annotated[uuid.UUID | None, Form()] = None,
) -> DocumentOut:
    data = await _read_limited(file, settings.document_max_bytes)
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
        kind=kind,
        title=title,
        expires_on=expires_on,
        trip_id=trip_id,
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
