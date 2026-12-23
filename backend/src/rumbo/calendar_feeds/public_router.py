import hashlib
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.calendar_feeds import service
from rumbo.calendar_feeds.content import load_calendar_content
from rumbo.calendar_feeds.ics import build_ics
from rumbo.common.client_ip import client_limit_key
from rumbo.common.db import get_session
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings, get_settings

# Anonymous subscription URL: no session, no cookie set, no CSRF (GET only).
public_router = APIRouter(prefix="/calendar", tags=["calendar"])

Db = Annotated[AsyncSession, Depends(get_session)]

_RATE_WINDOW_SECONDS = 60.0
_HEADERS = {"Cache-Control": "private, no-cache", "X-Robots-Tag": "noindex"}


def _rate_limit(request: Request, settings: Annotated[Settings, Depends(get_settings)]) -> None:
    """Per client IP; unknown tokens count too, so tokens cannot be guessed at speed."""
    state = request.app.state
    if not hasattr(state, "calendar_limiter"):
        state.calendar_limiter = RateLimiter(
            settings.calendar_feed_rate_limit, _RATE_WINDOW_SECONDS
        )
    if not state.calendar_limiter.allow(client_limit_key(request, settings)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many requests",
            headers={**_HEADERS, "Retry-After": str(int(_RATE_WINDOW_SECONDS))},
        )


def _etag_matches(header: str | None, etag: str) -> bool:
    if not header:
        return False
    candidates = [c.strip().removeprefix("W/") for c in header.split(",")]
    return "*" in candidates or etag in candidates


@public_router.get("/{token}.ics", dependencies=[Depends(_rate_limit)])
async def get_calendar_feed(token: str, request: Request, db: Db) -> Response:
    # Every failure (unknown, revoked, deleted trip, left member) is the same 404.
    not_found = HTTPException(status.HTTP_404_NOT_FOUND, "Not Found", headers=_HEADERS)
    feed = await service.resolve_feed(db, token)
    if feed is None:
        raise not_found
    content = await load_calendar_content(db, feed.trip_id, user_id=feed.user_id)
    if content is None:
        raise not_found
    body = build_ics(content).encode("utf-8")
    etag = f'"{hashlib.sha256(body).hexdigest()}"'
    headers = {**_HEADERS, "ETag": etag}
    if _etag_matches(request.headers.get("if-none-match"), etag):
        return Response(status_code=status.HTTP_304_NOT_MODIFIED, headers=headers)
    return Response(body, media_type="text/calendar; charset=utf-8", headers=headers)
