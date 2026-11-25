from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth import service
from rumbo.auth.models import Session, User
from rumbo.auth.schemas import AuthConfig, LinkRequest, SettingsUpdate, UserOut
from rumbo.common.auth import (
    clear_session_cookies,
    current_session,
    current_user,
    set_session_cookies,
)
from rumbo.common.client_ip import client_ip
from rumbo.common.db import get_session
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings, get_settings

router = APIRouter(prefix="/auth", tags=["auth"])
# Mounted at /api by main.py, so the path is /api/me. Write-only: the current user is read
# from GET /api/auth/me, which PATCH returns in the same shape.
me_router = APIRouter(prefix="/me", tags=["auth"])

# Silent limits (the response never changes, so they leak nothing). Per process.
_EMAIL_LIMIT = 5
_IP_LIMIT = 20
_WINDOW_SECONDS = 3600


def _limiters(request: Request) -> tuple[RateLimiter, RateLimiter]:
    state = request.app.state
    if not hasattr(state, "link_limiters"):
        state.link_limiters = (
            RateLimiter(_EMAIL_LIMIT, _WINDOW_SECONDS),
            RateLimiter(_IP_LIMIT, _WINDOW_SECONDS),
        )
    limiters: tuple[RateLimiter, RateLimiter] = state.link_limiters
    return limiters


@router.post("/link", status_code=status.HTTP_202_ACCEPTED)
async def request_link(
    body: LinkRequest,
    request: Request,
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> dict[str, str]:
    by_email, by_ip = _limiters(request)
    ip = client_ip(request, settings)
    # Evaluate both so each records the attempt.
    email_ok = by_email.allow(body.email)
    ip_ok = by_ip.allow(ip)
    if email_ok and ip_ok:
        await service.request_magic_link(db, settings, body.email)
    return {"status": "accepted"}


@router.get("/verify")
async def verify(
    token: str,
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> RedirectResponse:
    base = settings.public_app_url.rstrip("/")
    user = await service.consume_magic_link(db, token)
    if user is None:
        # Same answer for unknown, used and expired tokens.
        return RedirectResponse(f"{base}/login?error=invalid_link", status.HTTP_303_SEE_OTHER)
    session_token = await service.create_session(db, user)
    response = RedirectResponse(f"{base}/", status.HTTP_303_SEE_OTHER)
    set_session_cookies(response, settings, session_token)
    return response


@router.get("/config")
async def auth_config(settings: Annotated[Settings, Depends(get_settings)]) -> AuthConfig:
    return AuthConfig(
        dev_login=settings.dev_login,
        transit_plans=bool(settings.transit_contact),
        transit_sources_url=settings.transit_sources_url,
    )


def require_dev_login(settings: Annotated[Settings, Depends(get_settings)]) -> None:
    # A dependency, so it runs before body validation: with the flag off even a bad body gets 404.
    if not settings.dev_login:
        raise HTTPException(status.HTTP_404_NOT_FOUND)


@router.post(
    "/dev-login",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(require_dev_login)],
)
async def dev_login(
    body: LinkRequest,
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> Response:
    session_token = await service.dev_login(db, body.email)
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    set_session_cookies(response, settings, session_token)
    return response


@router.get("/me")
async def me(user: Annotated[User, Depends(current_user)]) -> UserOut:
    return UserOut.model_validate(user)


@me_router.patch("")
async def update_me(
    body: SettingsUpdate,
    user: Annotated[User, Depends(current_user)],
    db: Annotated[AsyncSession, Depends(get_session)],
) -> UserOut:
    # Only the signed-in user's own row is ever passed in, so no one else can be changed.
    changes = body.model_dump(exclude_unset=True)
    user = await service.update_settings(db, user, changes)
    return UserOut.model_validate(user)


@router.post("/logout", status_code=status.HTTP_204_NO_CONTENT)
async def logout(
    session: Annotated[Session, Depends(current_session)],
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> Response:
    await service.delete_session(db, session)
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    clear_session_cookies(response, settings)
    return response
