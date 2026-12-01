from typing import Annotated
from urllib.parse import quote, urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from fastapi.responses import RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth import service
from rumbo.auth.limits import link_limiters
from rumbo.auth.models import Session, User
from rumbo.auth.schemas import AuthConfig, LinkRequest, SettingsUpdate, UserOut, VerifyRequest
from rumbo.common.auth import (
    clear_session_cookies,
    current_session,
    current_user,
    set_session_cookies,
)
from rumbo.common.client_ip import client_ip
from rumbo.common.db import get_session
from rumbo.common.errors import CodedHTTPException
from rumbo.config import Settings, get_settings

router = APIRouter(prefix="/auth", tags=["auth"])
# Mounted at /api by main.py, so the path is /api/me. Write-only: the current user is read
# from GET /api/auth/me, which PATCH returns in the same shape.
me_router = APIRouter(prefix="/me", tags=["auth"])


@router.post("/link", status_code=status.HTTP_202_ACCEPTED)
async def request_link(
    body: LinkRequest,
    request: Request,
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> dict[str, str]:
    limiters = link_limiters(request, settings)
    ip = client_ip(request, settings)
    # Evaluate both so each records the attempt.
    email_ok = limiters.by_email.allow(body.email)
    ip_ok = limiters.by_ip.allow(ip)
    if email_ok and ip_ok:
        await service.request_magic_link(db, settings, body.email, mail_cap=limiters.instance)
    return {"status": "accepted"}


@router.get("/verify")
async def verify(
    token: str, settings: Annotated[Settings, Depends(get_settings)]
) -> RedirectResponse:
    """Links mailed before the sign-in page existed point here. Following one (a person, a mail
    scanner, a link preview) must not use the token, so it only forwards to the sign-in page."""
    base = settings.public_app_url.rstrip("/")
    return RedirectResponse(f"{base}/login/confirm#token={quote(token)}", status.HTTP_303_SEE_OTHER)


def require_same_origin(
    request: Request, settings: Annotated[Settings, Depends(get_settings)]
) -> None:
    """Only the app's own page may sign a browser in with a token (login CSRF): a request the
    browser marks as cross-site, or whose Origin is not the public URL, is refused."""
    site = request.headers.get("sec-fetch-site")
    if site is not None and site not in ("same-origin", "none"):
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Cross-site request refused")
    origin = request.headers.get("origin")
    parts = urlsplit(settings.public_app_url)
    if origin is not None and origin != f"{parts.scheme}://{parts.netloc}":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Cross-site request refused")


@router.post(
    "/verify",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(require_same_origin)],
)
async def confirm_link(
    body: VerifyRequest,
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> Response:
    user = await service.consume_magic_link(db, body.token)
    if user is None:
        # Same answer for unknown, used and expired tokens.
        raise CodedHTTPException(
            status.HTTP_400_BAD_REQUEST, "invalid_link", "This sign-in link is invalid or expired"
        )
    session_token = await service.create_session(db, user)
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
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


@router.post("/logout-all", status_code=status.HTTP_204_NO_CONTENT)
async def logout_all(
    session: Annotated[Session, Depends(current_session)],
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> Response:
    await service.delete_all_sessions(db, session.user_id)
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    clear_session_cookies(response, settings)
    return response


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
