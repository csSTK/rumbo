import uuid
from collections.abc import AsyncGenerator
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from rumbo.common.db import get_session
from rumbo.common.errors import CodedHTTPException
from rumbo.common.ratelimit import RateLimiter
from rumbo.common.uploads import declared_length
from rumbo.integrations.geocoding import GeocodedPlace, Geocoder, get_geocoder
from rumbo.integrations.routing import Router, get_router
from rumbo.pois.service import reroute_pending
from rumbo.trips.access import TripAccess, get_trip_access, require_trip_role
from rumbo.trips.models import TripMember
from rumbo.wishlist import import_service, service
from rumbo.wishlist.importing import MAX_BYTES, ImportRow, parse_import
from rumbo.wishlist.importing import ImportError as WishlistImportError
from rumbo.wishlist.schemas import (
    ImportCommit,
    ImportPreview,
    WishlistItemCreate,
    WishlistItemOut,
    WishlistItemUpdate,
)

router = APIRouter(prefix="/trips/{trip_id}/wishlist", tags=["wishlist"])

Viewer = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]
Db = Annotated[AsyncSession, Depends(get_session)]
Geo = Annotated[Geocoder, Depends(get_geocoder)]
Route = Annotated[Router, Depends(get_router)]

_CHUNK = 64 * 1024
_MULTIPART_SLACK = 64 * 1024
_PREVIEW_LIMIT = 10
_PREVIEW_WINDOW_SECONDS = 3600.0
_IMPORT_ERRORS = {
    "unsupported_format": (400, "wishlist_import_unsupported_format"),
    "malformed_file": (400, "wishlist_import_malformed"),
    "too_many_rows": (400, "wishlist_import_too_many_rows"),
    "empty_file": (400, "wishlist_import_empty"),
    "file_too_large": (413, "wishlist_import_too_large"),
}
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
async def list_items(access: Viewer, db: Db) -> list[WishlistItemOut]:
    """The live items in position order (every member, viewers too)."""
    return await service.item_outs(db, await service.live_items(db, access.trip.id))


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_item(access: Viewer, db: Db, body: WishlistItemCreate) -> WishlistItemOut:
    """Owners and editors only (403 for viewers); the place must be usable by the trip (422)."""
    item = await service.create_item(db, access, body)
    return (await service.item_outs(db, [item]))[0]


@router.patch("/{item_id}")
async def update_item(
    access: Viewer, db: Db, item_id: uuid.UUID, body: WishlistItemUpdate
) -> WishlistItemOut:
    item = await service.update_item(db, access, item_id, body)
    return (await service.item_outs(db, [item]))[0]


@router.delete("/{item_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_item(access: Viewer, db: Db, item_id: uuid.UUID) -> Response:
    await service.delete_item(db, access, item_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


def _too_large() -> CodedHTTPException:
    return CodedHTTPException(413, "wishlist_import_too_large", "File too large")


def _rate_limit(request: Request, user_id: uuid.UUID) -> None:
    state = request.app.state
    if not hasattr(state, "wishlist_import_limiter"):
        state.wishlist_import_limiter = RateLimiter(_PREVIEW_LIMIT, _PREVIEW_WINDOW_SECONDS)
    if not state.wishlist_import_limiter.allow(str(user_id)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many imports, try again later",
            headers={"Retry-After": str(int(_PREVIEW_WINDOW_SECONDS))},
        )


async def _read_upload(request: Request) -> tuple[str, bytes]:
    """The uploaded file's name and bytes; the body is counted as it streams in, so a missing
    or dishonest Content-Length cannot get past the cap."""
    max_body = MAX_BYTES + _MULTIPART_SLACK
    declared = declared_length(request)
    if declared is not None and declared > max_body:
        raise _too_large()
    if not request.headers.get("content-type", "").lower().startswith("multipart/form-data"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "Expected a multipart form")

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
        file = form.get("file")
        if not isinstance(file, UploadFile):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "file: field required")
        chunks: list[bytes] = []
        total = 0
        while chunk := await file.read(_CHUNK):
            total += len(chunk)
            if total > MAX_BYTES:
                raise _too_large()
            chunks.append(chunk)
        return file.filename or "", b"".join(chunks)
    finally:
        await form.close()


def _parse(filename: str, data: bytes) -> list[ImportRow]:
    try:
        return parse_import(filename, data)
    except WishlistImportError as error:
        status_code, code = _IMPORT_ERRORS[error.code]
        raise CodedHTTPException(status_code, code, "The file cannot be imported") from None


@router.post("/import/preview", openapi_extra=_UPLOAD_BODY)
async def import_preview(
    request: Request, access: Editor, db: Db, geocoder: Geo, route: Route
) -> ImportPreview:
    """Parse an uploaded Takeout CSV or KML and resolve its rows; nothing is saved (owners and
    editors only)."""
    user, trip_id = access.user, access.trip.id
    _rate_limit(request, user.id)
    # Release the pooled connection while a slow client sends the body.
    await db.commit()
    filename, data = await _read_upload(request)
    rows = _parse(filename, data)
    near, bbox = await import_service.geocoding_bias(db, access.trip)
    await db.commit()  # no connection held while the geocoder works
    todo = [i for i, row in enumerate(rows) if row.lat is None]
    results = await import_service.geocode_titles(
        [rows[i].name for i in todo], geocoder, near, bbox, lang=user.locale[:2]
    )
    found: list[GeocodedPlace | None] = [None] * len(rows)
    for i, result in zip(todo, results, strict=True):
        found[i] = result
    # The role may have changed while the body streamed and the geocoder ran.
    member = await db.get(TripMember, (trip_id, user.id))
    if member is not None:
        db.expire(member)
    db.expire(access.trip)
    access = await get_trip_access(db, user, trip_id, "editor")
    preview = await import_service.build_preview(db, access, rows, found)
    await db.commit()
    await reroute_pending(db, route, user.id)
    remaining = request.app.state.place_quota.remaining(str(user.id))
    return ImportPreview(rows=preview, place_quota_remaining=remaining)


@router.post("/import", status_code=status.HTTP_201_CREATED)
async def import_commit(
    request: Request, access: Editor, db: Db, body: ImportCommit
) -> list[WishlistItemOut]:
    """Append the chosen items in order, all or nothing (owners and editors only). Each
    coordinate item creates a place and is charged to the same daily place quota as sync."""
    # Charged all or nothing up front, so a refusal burns no quota units.
    new_places = sum(1 for item in body.items if item.place_id is None)
    quota = request.app.state.place_quota
    quota_key = str(access.user.id)
    charged = quota.charge_many(quota_key, new_places)
    if charged is None:
        raise CodedHTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "place_quota",
            "Daily limit for creating places reached",
        )
    try:
        items = await import_service.commit_items(db, access, body.items)
        outs = await service.item_outs(db, items)
        await db.commit()
    except BaseException:
        # Nothing was saved, so give back exactly the units this call charged.
        quota.refund(quota_key, charged)
        await db.rollback()
        raise
    return outs
