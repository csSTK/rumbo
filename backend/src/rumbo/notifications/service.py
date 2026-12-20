"""Notifications and push subscriptions. Every query is scoped to one user.

`create_notification` only adds to the caller's session: producers commit in their own
transaction, so a notification exists exactly when the change that caused it does.
"""

import uuid
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import Session, User
from rumbo.common.errors import CodedHTTPException
from rumbo.integrations.push.hosts import is_known_push_endpoint
from rumbo.notifications.models import (
    PUSH_KIND_GROUPS,
    NativePushSubscription,
    Notification,
    PushMute,
    PushSubscription,
)
from rumbo.notifications.schemas import (
    NativeSubscriptionIn,
    PushPreference,
    PushPreferencesUpdate,
    PushSubscriptionIn,
)

MAX_SUBSCRIPTIONS = 10
MAX_ENDPOINT = 2048


class PushNotConfigured(CodedHTTPException):
    """503 push_not_configured: the host has no VAPID keys, so push cannot be used."""

    def __init__(self) -> None:
        super().__init__(503, "push_not_configured", "Push notifications are not set up")


class NativePushNotConfigured(CodedHTTPException):
    """503 native_push_not_configured: the host has no credentials for that platform."""

    def __init__(self) -> None:
        super().__init__(
            503, "native_push_not_configured", "Push notifications for this app are not set up"
        )


def create_notification(
    session: AsyncSession,
    user_id: uuid.UUID,
    kind: str,
    trip_id: uuid.UUID | None = None,
    payload: dict[str, Any] | None = None,
) -> Notification:
    """Add a notification to `session` (no commit). `payload` holds only kind-specific params
    and a deep link path under `url`; never secrets."""
    notification = Notification(user_id=user_id, kind=kind, trip_id=trip_id, payload=payload or {})
    session.add(notification)
    return notification


async def list_notifications(
    session: AsyncSession, user: User, *, limit: int, offset: int
) -> tuple[list[Notification], bool]:
    """Newest first. Returns the page and whether more rows follow."""
    rows = list(
        (
            await session.scalars(
                select(Notification)
                .where(Notification.user_id == user.id)
                .order_by(Notification.created_at.desc(), Notification.id.desc())
                .limit(limit + 1)
                .offset(offset)
            )
        ).all()
    )
    return rows[:limit], len(rows) > limit


async def unread_count(session: AsyncSession, user: User) -> int:
    return (
        await session.scalar(
            select(func.count())
            .select_from(Notification)
            .where(Notification.user_id == user.id, Notification.read_at.is_(None))
        )
    ) or 0


async def mark_read(session: AsyncSession, user: User, notification_id: uuid.UUID) -> Notification:
    notification = await session.scalar(
        select(Notification).where(
            Notification.id == notification_id, Notification.user_id == user.id
        )
    )
    if notification is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Notification not found")
    if notification.read_at is None:
        notification.read_at = func.now()
        await session.flush()
        await session.refresh(notification)
        await session.commit()
    return notification


async def mark_all_read(session: AsyncSession, user: User) -> None:
    await session.execute(
        update(Notification)
        .where(Notification.user_id == user.id, Notification.read_at.is_(None))
        .values(read_at=func.now())
    )
    await session.commit()


def _validate_endpoint(endpoint: str) -> None:
    """Only endpoints of the known push services (no DNS at subscribe time; the sender also
    re-validates every request with the SSRF-safe client)."""
    if not is_known_push_endpoint(endpoint.strip()):
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT,
            "endpoint must be an https URL of a known push service",
        )


async def subscribe(
    session: AsyncSession,
    user: User,
    login: Session,
    body: PushSubscriptionIn,
    user_agent: str | None,
) -> PushSubscription:
    """Upsert by endpoint, bound to the calling login session. An endpoint that belongs to
    another user or session moves to this user and session (same browser, new login). At most
    MAX_SUBSCRIPTIONS per user: the oldest ones are deleted to make room (a device that stopped
    being used is the likeliest to be dead)."""
    _validate_endpoint(body.endpoint)
    ua = user_agent[:300] if user_agent else None
    sub = await session.scalar(
        select(PushSubscription).where(PushSubscription.endpoint == body.endpoint)
    )
    if sub is None:
        sub = PushSubscription(
            user_id=user.id,
            session_id=login.id,
            endpoint=body.endpoint,
            p256dh=body.keys.p256dh,
            auth=body.keys.auth,
            user_agent=ua,
        )
        session.add(sub)
    else:
        sub.user_id = user.id
        sub.session_id = login.id
        sub.p256dh = body.keys.p256dh
        sub.auth = body.keys.auth
        sub.user_agent = ua
    await session.flush()
    others = list(
        (
            await session.scalars(
                select(PushSubscription.id)
                .where(PushSubscription.user_id == user.id, PushSubscription.id != sub.id)
                .order_by(PushSubscription.created_at.desc(), PushSubscription.id.desc())
                .offset(MAX_SUBSCRIPTIONS - 1)
            )
        ).all()
    )
    if others:
        await session.execute(delete(PushSubscription).where(PushSubscription.id.in_(others)))
    await session.refresh(sub)
    await session.commit()
    return sub


async def unsubscribe(session: AsyncSession, user: User, endpoint: str) -> None:
    """Idempotent; only ever removes the caller's own subscription."""
    await session.execute(
        delete(PushSubscription).where(
            PushSubscription.user_id == user.id, PushSubscription.endpoint == endpoint
        )
    )
    await session.commit()


async def has_subscription(session: AsyncSession, login: Session, endpoint: str) -> bool:
    """Whether this login session owns the subscription for `endpoint`."""
    found = await session.scalar(
        select(PushSubscription.id).where(
            PushSubscription.session_id == login.id, PushSubscription.endpoint == endpoint
        )
    )
    return found is not None


async def get_push_preferences(session: AsyncSession, user: User) -> list[PushPreference]:
    """All groups in a fixed order; enabled unless the user muted the group."""
    muted = set(
        (
            await session.scalars(select(PushMute.kind_group).where(PushMute.user_id == user.id))
        ).all()
    )
    return [PushPreference(group=g, enabled=g not in muted) for g in PUSH_KIND_GROUPS]


async def update_push_preferences(
    session: AsyncSession, user: User, body: PushPreferencesUpdate
) -> list[PushPreference]:
    """Mute or unmute the listed groups for the caller; other groups stay as they are."""
    wanted = {i.group: i.enabled for i in body.items}
    to_mute = [g for g, enabled in wanted.items() if not enabled]
    to_unmute = [g for g, enabled in wanted.items() if enabled]
    if to_mute:
        await session.execute(
            pg_insert(PushMute)
            .values([{"user_id": user.id, "kind_group": g} for g in to_mute])
            .on_conflict_do_nothing(constraint="uq_notification_push_mutes_user_group")
        )
    if to_unmute:
        await session.execute(
            delete(PushMute).where(PushMute.user_id == user.id, PushMute.kind_group.in_(to_unmute))
        )
    await session.commit()
    return await get_push_preferences(session, user)


async def register_native(
    session: AsyncSession, user: User, login: Session, body: NativeSubscriptionIn
) -> NativePushSubscription:
    """Upsert by token. A token that belongs to another user or session (same device, new
    login) moves to this user and session. At most MAX_SUBSCRIPTIONS native devices per user:
    the oldest are deleted to make room. The token is never logged."""
    now = func.now()
    await session.execute(
        pg_insert(NativePushSubscription)
        .values(
            id=uuid.uuid4(),
            user_id=user.id,
            session_id=login.id,
            platform=body.platform,
            token=body.token,
        )
        .on_conflict_do_update(
            index_elements=[NativePushSubscription.token],
            set_={
                "user_id": user.id,
                "session_id": login.id,
                "platform": body.platform,
                "updated_at": now,
            },
        )
    )
    sub = await session.scalar(
        select(NativePushSubscription)
        .where(NativePushSubscription.token == body.token)
        .execution_options(populate_existing=True)
    )
    if sub is None:  # pragma: no cover - the upsert above guarantees the row
        raise RuntimeError("native subscription vanished")
    others = list(
        (
            await session.scalars(
                select(NativePushSubscription.id)
                .where(
                    NativePushSubscription.user_id == user.id, NativePushSubscription.id != sub.id
                )
                .order_by(
                    NativePushSubscription.created_at.desc(), NativePushSubscription.id.desc()
                )
                .offset(MAX_SUBSCRIPTIONS - 1)
            )
        ).all()
    )
    if others:
        await session.execute(
            delete(NativePushSubscription).where(NativePushSubscription.id.in_(others))
        )
    await session.commit()
    await session.refresh(sub)
    return sub


async def unregister_native(session: AsyncSession, user: User, token: str) -> None:
    """Idempotent; only ever removes the caller's own row."""
    await session.execute(
        delete(NativePushSubscription).where(
            NativePushSubscription.user_id == user.id, NativePushSubscription.token == token
        )
    )
    await session.commit()
