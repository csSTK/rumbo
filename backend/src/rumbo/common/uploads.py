import re
import uuid

from fastapi import HTTPException, Request, status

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
