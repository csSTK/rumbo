from typing import Annotated
from urllib.parse import quote, urlsplit

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Depends,
    HTTPException,
    Request,
    Response,
    status,
)
from fastapi.responses import JSONResponse, RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.auth import service
from rumbo.auth.limits import WINDOW_SECONDS, code_limiters, link_limiters
from rumbo.auth.models import Session, User
from rumbo.auth.schemas import (
    AuthConfig,
    CodeOut,
    CodeRequest,
    LinkRequest,
    SettingsUpdate,
    UserOut,
    VerifyRequest,
)
from rumbo.common.auth import (
    SESSION_COOKIE,
    clear_session_cookies,
    current_session,
    current_user,
    set_session_cookies,
)
from rumbo.common.client_ip import client_limit_key
from rumbo.common.db import get_session, get_sessionmaker
from rumbo.common.errors import CodedHTTPException
from rumbo.config import Settings, get_settings

NONCE_COOKIE = "rumbo_login_nonce"

router = APIRouter(prefix="/auth", tags=["auth"])
# Mounted at /api by main.py, so the path is /api/me. Write-only: the current user is read
# from GET /api/auth/me, which PATCH returns in the same shape.
me_router = APIRouter(prefix="/me", tags=["auth"])


def get_background_sessionmaker() -> async_sessionmaker[AsyncSession]:
    """The sessions the login mail run after the answer uses (its own, not the request's)."""
    return get_sessionmaker()


@router.post("/link", status_code=status.HTTP_202_ACCEPTED)
async def request_link(
    body: LinkRequest,
    request: Request,
    response: Response,
    background: BackgroundTasks,
    db: Annotated[AsyncSession, Depends(get_session)],
    sessionmaker: Annotated[async_sessionmaker[AsyncSession], Depends(get_background_sessionmaker)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> dict[str, str]:
    # The nonce cookie binds the link to this browser. It is set whatever the address is (known,
    # unknown, not allowed, limited), so the response reveals nothing about the address.
    # A cookie is kept only while it belongs to an unused, unexpired link (so a second request
    # does not break the binding of an earlier link); any other value, e.g. one planted by a
    # sibling subdomain, is replaced. The check uses the cookie only, before any address branching.
    existing = request.cookies.get(NONCE_COOKIE)
    if (
        existing
        and service.well_formed_nonce(existing)
        and await service.nonce_is_live(db, existing)
    ):
        nonce = existing
    else:
        nonce = service.new_nonce()
    response.set_cookie(
        NONCE_COOKIE,
        nonce,
        max_age=int(service.MAGIC_LINK_TTL.total_seconds()),
        httponly=True,
        secure=settings.cookie_secure,
        samesite="lax",
        path="/api/auth",
    )
    limiters = link_limiters(request, settings)
    ip_key = client_limit_key(request, settings)
    # IP first, and a refused IP never charges the address: otherwise one client past its own
    # limit could still use up the quota of any number of addresses.
    if limiters.by_ip.allow(ip_key) and limiters.by_email.allow(body.email):
        # Lookup, insert and mail all run after the answer, so that its time is the same for
        # every address. The server waits for them on a normal shutdown.
        background.add_task(
            service.request_magic_link_after_answer,
            sessionmaker,
            settings,
            body.email,
            mail_cap=limiters.instance,
            nonce=nonce,
            user_agent=request.headers.get("user-agent"),
            locale=body.locale,
        )
    # The request's session outlives the background task: give its connection back now.
    await db.commit()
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


def _clear_nonce(response: Response, settings: Settings) -> None:
    response.delete_cookie(
        NONCE_COOKIE,
        path="/api/auth",
        secure=settings.cookie_secure,
        httponly=True,
        samesite="lax",
    )


@router.post(
    "/verify",
    dependencies=[Depends(require_same_origin)],
    responses={204: {"description": "Signed in"}, 200: {"model": CodeOut}},
)
async def confirm_link(
    body: VerifyRequest,
    request: Request,
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> Response:
    """Sign in with the link's token when this is the browser that requested it (or `force`);
    from any other browser answer 200 with a code to type on the requesting device instead."""
    result = await service.open_link(
        db, settings, body.token, request.cookies.get(NONCE_COOKIE), force=body.force
    )
    if result is None:
        # Same answer for unknown, used and expired tokens.
        raise CodedHTTPException(
            status.HTTP_400_BAD_REQUEST, "invalid_link", "This sign-in link is invalid or expired"
        )
    if isinstance(result, service.PendingCode):
        out = CodeOut(
            code=result.code, device_hint=result.device_hint, requested_at=result.requested_at
        )
        return JSONResponse(out.model_dump(mode="json"), headers={"Cache-Control": "no-store"})
    session_token = await service.create_session(db, result, request.cookies.get(SESSION_COOKIE))
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    set_session_cookies(response, settings, session_token)
    _clear_nonce(response, settings)
    return response


@router.post(
    "/code",
    status_code=status.HTTP_204_NO_CONTENT,
    dependencies=[Depends(require_same_origin)],
)
async def sign_in_with_code(
    body: CodeRequest,
    request: Request,
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> Response:
    limiters = code_limiters(request)
    nonce = request.cookies.get(NONCE_COOKIE)
    limited = CodedHTTPException(
        status.HTTP_429_TOO_MANY_REQUESTS,
        "rate_limited",
        "Too many attempts, try again later",
        headers={"Retry-After": str(WINDOW_SECONDS)},
    )
    # Refused per IP first: no database work and no charge to the instance-wide cap.
    if not limiters.by_ip.allow(client_limit_key(request, settings)):
        raise limited
    # The instance-wide cap only counts tries of a real requester, so noise from many addresses
    # cannot lock everyone out of code sign-in.
    if await service.nonce_is_live(db, nonce) and not limiters.instance.allow("instance"):
        raise limited
    user = await service.verify_code(db, settings, nonce, body.code)
    if user is None:
        # Same answer for a wrong, expired, used or burned code and for a missing nonce.
        raise CodedHTTPException(
            status.HTTP_400_BAD_REQUEST, "invalid_code", "This code is invalid or expired"
        )
    session_token = await service.create_session(db, user, request.cookies.get(SESSION_COOKIE))
    response = Response(status_code=status.HTTP_204_NO_CONTENT)
    set_session_cookies(response, settings, session_token)
    _clear_nonce(response, settings)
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
    request: Request,
    db: Annotated[AsyncSession, Depends(get_session)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> Response:
    session_token = await service.dev_login(db, body.email, request.cookies.get(SESSION_COOKIE))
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
