"""Calendar account API: `/api/me/calendar-account`, and the per-trip link in `link_router`.

Session and CSRF like the other `/me` routes. The Google callback is a plain GET the browser
follows from Google: it carries a one-time code and state in the query string, so the route is
excluded from access logs (`common/log_redaction.py`, nginx) and nothing here logs the request.
"""

import uuid
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request, Response, status
from fastapi.responses import RedirectResponse
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import Session, User
from rumbo.calendar_sync import links, service
from rumbo.calendar_sync.accounts import CalendarProviders
from rumbo.calendar_sync.schemas import (
    CalDavConnectIn,
    CalendarAccountOut,
    CalendarInfoOut,
    CalendarItemOut,
    CalendarLinkIn,
    CalendarLinkOut,
    GoogleStartOut,
)
from rumbo.common.auth import current_session, current_user
from rumbo.common.client_ip import client_limit_key
from rumbo.common.db import get_session
from rumbo.common.errors import CodedHTTPException
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings, get_settings
from rumbo.trips.access import TripAccess, require_trip_role

router = APIRouter(prefix="/me/calendar-account", tags=["calendar-account"])

Db = Annotated[AsyncSession, Depends(get_session)]
CurrentUser = Annotated[User, Depends(current_user)]
CurrentSession = Annotated[Session, Depends(current_session)]

_NO_STORE = {"Cache-Control": "no-store"}
# Starting a connect or trying a CalDAV login is rare: per client IP and per user per hour.
_WINDOW_SECONDS = 3600.0
_IP_LIMIT = 30
_USER_LIMIT = 10
SETTINGS_PATH = "/settings/calendar"


def get_providers(settings: Annotated[Settings, Depends(get_settings)]) -> CalendarProviders:
    """The provider adapters; tests override this with fakes."""
    return CalendarProviders(settings)


Providers = Annotated[CalendarProviders, Depends(get_providers)]


def _connect_limit(
    request: Request, user: CurrentUser, settings: Annotated[Settings, Depends(get_settings)]
) -> None:
    state = request.app.state
    if not hasattr(state, "calendar_connect_limiters"):
        state.calendar_connect_limiters = (
            RateLimiter(_IP_LIMIT, _WINDOW_SECONDS),
            RateLimiter(_USER_LIMIT, _WINDOW_SECONDS),
        )
    by_ip, by_user = state.calendar_connect_limiters
    # Both always run, so a refusal on one still consumes the other's quota.
    ip_ok = by_ip.allow(client_limit_key(request, settings))
    user_ok = by_user.allow(str(user.id))
    if not (ip_ok and user_ok):
        raise CodedHTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "rate_limited",
            "Too many requests",
            headers={"Retry-After": str(int(_WINDOW_SECONDS))},
        )


@router.get("")
async def get_status(
    response: Response, user: CurrentUser, db: Db, providers: Providers
) -> CalendarAccountOut:
    response.headers.update(_NO_STORE)
    return service.status_view(await service.get_account(db, user.id), providers)


@router.post("/google/start", dependencies=[Depends(_connect_limit)])
async def google_start(
    response: Response, user: CurrentUser, session: CurrentSession, db: Db, providers: Providers
) -> GoogleStartOut:
    response.headers.update(_NO_STORE)
    return GoogleStartOut(
        authorization_url=await service.start_google(db, user.id, session, providers)
    )


@router.get("/google/callback", response_class=RedirectResponse, status_code=303)
async def google_callback(
    user: CurrentUser,
    session: CurrentSession,
    db: Db,
    providers: Providers,
    code: Annotated[str | None, Query(max_length=2048)] = None,
    state: Annotated[str | None, Query(max_length=512)] = None,
    error: Annotated[str | None, Query(max_length=256)] = None,
) -> RedirectResponse:
    result = await service.finish_google(
        db, user.id, session, providers, code=code, state=state, error=error
    )
    return RedirectResponse(f"{SETTINGS_PATH}?result={result}", status_code=303, headers=_NO_STORE)


@router.post("/caldav", status_code=status.HTTP_201_CREATED, dependencies=[Depends(_connect_limit)])
async def connect_caldav(
    body: CalDavConnectIn, response: Response, user: CurrentUser, db: Db, providers: Providers
) -> CalendarAccountOut:
    response.headers.update(_NO_STORE)
    account = await service.connect_caldav(db, user.id, body, providers)
    return service.status_view(account, providers)


@router.get("/calendars")
async def list_calendars(
    response: Response, user: CurrentUser, db: Db, providers: Providers
) -> list[CalendarInfoOut]:
    response.headers.update(_NO_STORE)
    return await service.list_calendars(db, user.id, providers)


@router.delete("", status_code=status.HTTP_204_NO_CONTENT)
async def disconnect(user: CurrentUser, db: Db) -> Response:
    await service.disconnect(db, user.id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# -- Per-trip link: every member (viewer and up) manages only their own; non-members get 404 --

link_router = APIRouter(prefix="/trips/{trip_id}/calendar-link", tags=["calendar-link"])
Member = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]


@link_router.get("")
async def get_link(
    trip_id: uuid.UUID, response: Response, access: Member, db: Db
) -> CalendarLinkOut:
    response.headers.update(_NO_STORE)
    return links.link_view(await links.get_link(db, access.trip.id, access.user.id))


@link_router.put("")
async def put_link(
    trip_id: uuid.UUID,
    body: CalendarLinkIn,
    response: Response,
    access: Member,
    db: Db,
    providers: Providers,
) -> CalendarLinkOut:
    response.headers.update(_NO_STORE)
    link = await links.enable(db, access.trip.id, access.user.id, body.calendar_id, providers)
    return links.link_view(link)


@link_router.delete("", status_code=status.HTTP_204_NO_CONTENT)
async def delete_link(trip_id: uuid.UUID, access: Member, db: Db) -> Response:
    await links.disable(db, access.trip.id, access.user.id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


# -- Items the pull job left for the caller (own link only; no link gives 404) ---------------


@link_router.get("/items")
async def list_items(
    trip_id: uuid.UUID, response: Response, access: Member, db: Db
) -> list[CalendarItemOut]:
    response.headers.update(_NO_STORE)
    link = await links.own_link(db, access.trip.id, access.user.id)
    return await links.list_items(db, link, datetime.now(UTC))


@link_router.post("/items/{item_id}/confirm", status_code=status.HTTP_204_NO_CONTENT)
async def confirm_item(trip_id: uuid.UUID, item_id: uuid.UUID, access: Editor, db: Db) -> Response:
    link = await links.own_link(db, access.trip.id, access.user.id)
    await links.confirm_removal(db, access, link, item_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@link_router.post("/items/{item_id}/keep", status_code=status.HTTP_204_NO_CONTENT)
async def keep_item(trip_id: uuid.UUID, item_id: uuid.UUID, access: Member, db: Db) -> Response:
    link = await links.own_link(db, access.trip.id, access.user.id)
    await links.keep_removal(db, link, item_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@link_router.post("/items/{item_id}/dismiss-note", status_code=status.HTTP_204_NO_CONTENT)
async def dismiss_item_note(
    trip_id: uuid.UUID, item_id: uuid.UUID, access: Member, db: Db
) -> Response:
    link = await links.own_link(db, access.trip.id, access.user.id)
    await links.dismiss_note(db, link, item_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
