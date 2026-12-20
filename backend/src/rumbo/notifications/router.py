import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import Session, User
from rumbo.common.auth import current_session, current_user
from rumbo.common.db import get_session
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings, get_settings
from rumbo.integrations.push import get_native_senders
from rumbo.integrations.push.webpush import get_push_sender
from rumbo.notifications import service
from rumbo.notifications.schemas import (
    NativeConfigured,
    NativeSubscriptionDelete,
    NativeSubscriptionIn,
    NativeSubscriptionOut,
    NotificationOut,
    NotificationPage,
    PushPreferences,
    PushPreferencesUpdate,
    PushPublicKey,
    PushSubscriptionCheck,
    PushSubscriptionDelete,
    PushSubscriptionIn,
    PushSubscriptionOut,
)

push_router = APIRouter(prefix="/push", tags=["push"])
router = APIRouter(prefix="/notifications", tags=["notifications"])

Db = Annotated[AsyncSession, Depends(get_session)]
CurrentUser = Annotated[User, Depends(current_user)]
CurrentSession = Annotated[Session, Depends(current_session)]
AppSettings = Annotated[Settings, Depends(get_settings)]
_SUBSCRIBE_LIMIT = 20
_SUBSCRIBE_WINDOW_SECONDS = 3600.0


def _rate_limit_subscribe(request: Request, user_id: uuid.UUID) -> None:
    state = request.app.state
    if not hasattr(state, "push_subscribe_limiter"):
        state.push_subscribe_limiter = RateLimiter(_SUBSCRIBE_LIMIT, _SUBSCRIBE_WINDOW_SECONDS)
    if not state.push_subscribe_limiter.allow(str(user_id)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many subscription changes, try again later",
            headers={"Retry-After": str(int(_SUBSCRIBE_WINDOW_SECONDS))},
        )


async def _public_key(settings: Settings) -> str | None:
    """The VAPID public key, or None when push is not (validly) configured."""
    sender = get_push_sender(settings)
    if sender is None:
        return None
    try:
        return sender.public_key
    finally:
        await sender.aclose()


async def _native_configured(settings: Settings) -> NativeConfigured:
    senders = get_native_senders(settings)
    try:
        return NativeConfigured(android="android" in senders, ios="ios" in senders)
    finally:
        for sender in senders.values():
            await sender.aclose()


@push_router.get("/public-key")
async def public_key(_: CurrentUser, settings: AppSettings) -> PushPublicKey:
    key = await _public_key(settings)
    return PushPublicKey(
        configured=key is not None, public_key=key, native=await _native_configured(settings)
    )


@push_router.post("/subscriptions", status_code=status.HTTP_201_CREATED)
async def subscribe(
    body: PushSubscriptionIn,
    request: Request,
    user: CurrentUser,
    login: CurrentSession,
    db: Db,
    settings: AppSettings,
    user_agent: Annotated[str | None, Header()] = None,
) -> PushSubscriptionOut:
    if await _public_key(settings) is None:
        raise service.PushNotConfigured()
    _rate_limit_subscribe(request, user.id)
    sub = await service.subscribe(db, user, login, body, user_agent)
    return PushSubscriptionOut.model_validate(sub)


@push_router.post("/subscriptions/check")
async def check_subscription(
    body: PushSubscriptionDelete, login: CurrentSession, db: Db
) -> PushSubscriptionCheck:
    """Whether this login session still owns the browser's subscription (it does not after a
    sign-out and a new sign-in), so the settings switch can show the real state."""
    return PushSubscriptionCheck(
        subscribed=await service.has_subscription(db, login, body.endpoint)
    )


@push_router.delete("/subscriptions", status_code=status.HTTP_204_NO_CONTENT)
async def unsubscribe(body: PushSubscriptionDelete, user: CurrentUser, db: Db) -> Response:
    await service.unsubscribe(db, user, body.endpoint)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@push_router.post("/native-subscriptions", status_code=status.HTTP_201_CREATED)
async def register_native(
    body: NativeSubscriptionIn,
    request: Request,
    user: CurrentUser,
    login: CurrentSession,
    db: Db,
    settings: AppSettings,
) -> NativeSubscriptionOut:
    if not getattr(await _native_configured(settings), body.platform):
        raise service.NativePushNotConfigured()
    _rate_limit_subscribe(request, user.id)
    sub = await service.register_native(db, user, login, body)
    return NativeSubscriptionOut.model_validate(sub)


@push_router.delete("/native-subscriptions", status_code=status.HTTP_204_NO_CONTENT)
async def unregister_native(body: NativeSubscriptionDelete, user: CurrentUser, db: Db) -> Response:
    await service.unregister_native(db, user, body.token)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("")
async def list_notifications(
    user: CurrentUser,
    db: Db,
    limit: Annotated[int, Query(ge=1, le=100)] = 30,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> NotificationPage:
    rows, has_more = await service.list_notifications(db, user, limit=limit, offset=offset)
    return NotificationPage(
        items=[NotificationOut.model_validate(n) for n in rows],
        unread_count=await service.unread_count(db, user),
        has_more=has_more,
    )


@router.get("/preferences")
async def get_preferences(user: CurrentUser, db: Db) -> PushPreferences:
    return PushPreferences(items=await service.get_push_preferences(db, user))


@router.put("/preferences")
async def put_preferences(
    body: PushPreferencesUpdate, user: CurrentUser, db: Db
) -> PushPreferences:
    return PushPreferences(items=await service.update_push_preferences(db, user, body))


@router.post("/read-all", status_code=status.HTTP_204_NO_CONTENT)
async def read_all(user: CurrentUser, db: Db) -> Response:
    await service.mark_all_read(db, user)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{notification_id}/read")
async def read(notification_id: uuid.UUID, user: CurrentUser, db: Db) -> NotificationOut:
    return NotificationOut.model_validate(await service.mark_read(db, user, notification_id))
