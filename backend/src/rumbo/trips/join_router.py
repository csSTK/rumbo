"""Public join endpoints of group invite links (`/api/join/{token}`).

Preview needs no session and has no side effects; joining needs a session and CSRF. Every dead
token (unknown, expired, revoked, rotated, used up, deleted trip) gets the same 404. The token is
never logged: it only appears in the request path, which the access log redaction covers.
"""

import uuid
from datetime import date
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import SESSION_COOKIE, current_session, current_user, hash_token
from rumbo.common.client_ip import client_limit_key
from rumbo.common.db import get_session
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings, get_settings
from rumbo.trips import invite_links

router = APIRouter(prefix="/join", tags=["join"])

Db = Annotated[AsyncSession, Depends(get_session)]

_IP_WINDOW_SECONDS = 60.0
_TOKEN_WINDOW_SECONDS = 3600.0
_NO_STORE = {"Cache-Control": "no-store"}


class JoinPreview(BaseModel):
    trip_title: str
    owner_name: str | None
    role: str
    start_date: date | None
    end_date: date | None
    # None without a session.
    already_member: bool | None


class JoinOut(BaseModel):
    trip_id: uuid.UUID
    joined: bool


def _limited(window: float) -> HTTPException:
    return HTTPException(
        status.HTTP_429_TOO_MANY_REQUESTS,
        "Too many requests",
        headers={**_NO_STORE, "Retry-After": str(int(window))},
    )


def _rate_limit(
    token: str, request: Request, settings: Annotated[Settings, Depends(get_settings)]
) -> None:
    """Per client IP (dead tokens count too) and per token hash, for preview and join alike."""
    state = request.app.state
    if not hasattr(state, "join_ip_limiter"):
        state.join_ip_limiter = RateLimiter(settings.join_ip_rate_limit, _IP_WINDOW_SECONDS)
    if not hasattr(state, "join_token_limiter"):
        state.join_token_limiter = RateLimiter(
            settings.join_token_rate_limit, _TOKEN_WINDOW_SECONDS
        )
    if not state.join_ip_limiter.allow(client_limit_key(request, settings)):
        raise _limited(_IP_WINDOW_SECONDS)
    if not state.join_token_limiter.allow(hash_token(token)):
        raise _limited(_TOKEN_WINDOW_SECONDS)


async def _optional_user(
    request: Request,
    response: Response,
    db: Db,
    settings: Annotated[Settings, Depends(get_settings)],
) -> User | None:
    if not request.cookies.get(SESSION_COOKIE):
        return None
    try:
        session = await current_session(request, response, db, settings)
    except HTTPException as e:
        if e.status_code == status.HTTP_401_UNAUTHORIZED:
            return None
        raise
    return await db.get(User, session.user_id)


@router.get("/{token}", response_model=JoinPreview, dependencies=[Depends(_rate_limit)])
async def preview_link(
    token: str,
    response: Response,
    db: Db,
    user: Annotated[User | None, Depends(_optional_user)],
) -> JoinPreview:
    found = await invite_links.preview(db, token)
    response.headers.update(_NO_STORE)
    member = None if user is None else await invite_links.is_member(db, found.trip_id, user.id)
    return JoinPreview(
        trip_title=found.trip_title,
        owner_name=found.owner_name,
        role=found.role,
        start_date=found.start_date,
        end_date=found.end_date,
        already_member=member,
    )


@router.post("/{token}", response_model=JoinOut, dependencies=[Depends(_rate_limit)])
async def join(
    token: str, response: Response, db: Db, user: Annotated[User, Depends(current_user)]
) -> JoinOut:
    result = await invite_links.join_link(db, user, token)
    response.headers.update(_NO_STORE)
    response.status_code = status.HTTP_201_CREATED if result.joined else status.HTTP_200_OK
    return JoinOut(trip_id=result.trip_id, joined=result.joined)
