import hashlib
import hmac
from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import Depends, HTTPException, Request, Response, status
from sqlalchemy import ColumnElement, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import Session, User
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings

SESSION_COOKIE = "rumbo_session"
CSRF_COOKIE = "rumbo_csrf"
# With secure cookies the CSRF cookie uses the __Host- prefix: the browser then only accepts it
# with Secure, Path=/ and no Domain, so a sibling subdomain cannot plant a second one.
CSRF_COOKIE_HOST = "__Host-rumbo_csrf"
CSRF_HEADER = "X-CSRF-Token"
SESSION_TTL = timedelta(days=30)
# The session is only extended (DB write + new cookie) if last used longer ago than this.
SESSION_REFRESH_AFTER = timedelta(hours=1)
_SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def csrf_cookie_name(settings: Settings) -> str:
    return CSRF_COOKIE_HOST if settings.cookie_secure else CSRF_COOKIE


def csrf_token_for(settings: Settings, session_token: str) -> str:
    """CSRF token bound to one session: HMAC(server key, session cookie value).

    A cookie injected from a sibling subdomain cannot forge it without the server key.
    """
    key = hmac.new(
        settings.require_secret_key().encode(), b"rumbo-csrf-v1", hashlib.sha256
    ).digest()
    return hmac.new(key, session_token.encode(), hashlib.sha256).hexdigest()


def set_csrf_cookie(response: Response, settings: Settings, session_token: str) -> None:
    # Readable by the frontend so it can echo the value in the X-CSRF-Token header.
    response.set_cookie(
        csrf_cookie_name(settings),
        csrf_token_for(settings, session_token),
        max_age=int(SESSION_TTL.total_seconds()),
        httponly=False,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/",
    )


def set_session_cookies(response: Response, settings: Settings, session_token: str) -> None:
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
    set_csrf_cookie(response, settings, session_token)


def clear_session_cookies(response: Response, settings: Settings) -> None:
    response.delete_cookie(SESSION_COOKIE, path="/")
    # __Host- cookies can only be deleted with Secure set.
    response.delete_cookie(
        csrf_cookie_name(settings), path="/", secure=settings.cookie_secure, samesite="lax"
    )


def session_validity_conditions(
    settings: Settings, now: datetime
) -> tuple[ColumnElement[bool], ...]:
    """WHERE conditions of a still-valid session at `now`: not expired and younger than the
    absolute maximum age. The one rule behind `current_session` and the push delivery job."""
    max_age = timedelta(days=settings.session_max_days)
    return (Session.expires_at > now, Session.created_at > now - max_age)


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
    max_age = timedelta(days=settings.session_max_days)
    session = await db.scalar(
        select(Session).where(
            Session.session_hash == hash_token(token),
            *session_validity_conditions(settings, now),
        )
    )
    if session is None:
        raise _unauthorized()

    expected_csrf = csrf_token_for(settings, token)
    if request.method not in _SAFE_METHODS:
        # Double submit, but the value must also be the one derived from this session.
        cookie = request.cookies.get(csrf_cookie_name(settings), "")
        header = request.headers.get(CSRF_HEADER, "")
        if (
            not header
            or not hmac.compare_digest(cookie.encode(), header.encode())
            or not hmac.compare_digest(header.encode(), expected_csrf.encode())
        ):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Invalid CSRF token")
    elif request.cookies.get(csrf_cookie_name(settings)) != expected_csrf:
        # Sessions from before the binding (random cookie) or an injected cookie: re-issue it.
        set_csrf_cookie(response, settings, token)

    if now - session.last_seen_at > SESSION_REFRESH_AFTER:
        session.last_seen_at = now
        # Sliding window, but never past the absolute end of the session.
        session.expires_at = min(now + SESSION_TTL, session.created_at + max_age)
        await db.commit()
        set_session_cookies(response, settings, token)
    return session


async def current_user(
    session: Annotated[Session, Depends(current_session)],
    db: Annotated[AsyncSession, Depends(get_session)],
) -> User:
    user = await db.get(User, session.user_id)
    if user is None:
        raise _unauthorized()
    return user
