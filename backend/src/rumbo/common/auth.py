import hashlib
import hmac
from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import Depends, HTTPException, Request, Response, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import Session, User
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings

SESSION_COOKIE = "rumbo_session"
CSRF_COOKIE = "rumbo_csrf"
CSRF_HEADER = "X-CSRF-Token"
SESSION_TTL = timedelta(days=30)
# The session is only extended (DB write + new cookie) if last used longer ago than this.
SESSION_REFRESH_AFTER = timedelta(hours=1)
_SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def set_session_cookies(
    response: Response, settings: Settings, session_token: str, csrf_token: str | None
) -> None:
    max_age = int(SESSION_TTL.total_seconds())
    response.set_cookie(
        SESSION_COOKIE,
        session_token,
        max_age=max_age,
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/",
    )
    if csrf_token:
        # Readable by the frontend so it can echo the value in the X-CSRF-Token header.
        response.set_cookie(
            CSRF_COOKIE,
            csrf_token,
            max_age=max_age,
            httponly=False,
            secure=settings.cookie_secure,
            samesite="lax",
            path="/",
        )


def clear_session_cookies(response: Response) -> None:
    response.delete_cookie(SESSION_COOKIE, path="/")
    response.delete_cookie(CSRF_COOKIE, path="/")


def _unauthorized() -> HTTPException:
    return HTTPException(status.HTTP_401_UNAUTHORIZED, "Not signed in")


async def current_session(
    request: Request,
    response: Response,
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> Session:
    """The valid session of the request (401 if none) with CSRF enforced on writes (403)."""
    token = request.cookies.get(SESSION_COOKIE)
    if not token:
        raise _unauthorized()
    now = datetime.now(UTC)
    session = await db.scalar(
        select(Session).where(Session.session_hash == hash_token(token), Session.expires_at > now)
    )
    if session is None:
        raise _unauthorized()

    if request.method not in _SAFE_METHODS:
        cookie = request.cookies.get(CSRF_COOKIE, "")
        header = request.headers.get(CSRF_HEADER, "")
        if not cookie or not hmac.compare_digest(cookie.encode(), header.encode()):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Invalid CSRF token")

    if now - session.last_seen_at > SESSION_REFRESH_AFTER:
        session.last_seen_at = now
        session.expires_at = now + SESSION_TTL
        await db.commit()
        set_session_cookies(response, settings, token, request.cookies.get(CSRF_COOKIE))
    return session


async def current_user(
    session: Annotated[Session, Depends(current_session)],
    db: Annotated[AsyncSession, Depends(get_session)],
) -> User:
    user = await db.get(User, session.user_id)
    if user is None:
        raise _unauthorized()
    return user
