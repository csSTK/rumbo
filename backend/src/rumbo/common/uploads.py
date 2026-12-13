import re
import uuid
from collections.abc import AsyncGenerator

from fastapi import HTTPException, Request, status
from starlette.datastructures import UploadFile
from starlette.formparsers import MultiPartException, MultiPartParser

from rumbo.common.ratelimit import RateLimiter

UPLOAD_WINDOW_SECONDS = 60.0

_ASCII_DIGITS = re.compile(r"[0-9]+")


def declared_length(request: Request) -> int | None:
    """The Content-Length as an int; only ASCII digits are valid (str.isdigit accepts more)."""
    declared = request.headers.get("content-length")
    if declared is None:
        return None
    if not _ASCII_DIGITS.fullmatch(declared):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Invalid Content-Length")
    return int(declared)


def enforce_upload_rate(request: Request, user_id: uuid.UUID, name: str, limit: int) -> None:
    """429 when the user has made more than `limit` uploads of this kind in the last minute.
    The limiter lives on app.state (per process), one per `name`."""
    state = request.app.state
    if not hasattr(state, name):
        setattr(state, name, RateLimiter(limit, UPLOAD_WINDOW_SECONDS))
    if not getattr(state, name).allow(str(user_id)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many uploads, try again later",
            headers={"Retry-After": str(int(UPLOAD_WINDOW_SECONDS))},
        )


# --- one multipart file (booking file import, plan import) ---

_CHUNK = 64 * 1024
_MULTIPART_SLACK = 64 * 1024  # framing around the file and the trip_id field
FILE_BODY: dict[str, object] = {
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


async def read_form_file(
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
