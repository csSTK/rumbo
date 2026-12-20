import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    Text,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, IdTimestampMixin

NOTIFICATION_KINDS = (
    "transport_delay",
    "transport_cancelled",
    "platform_change",
    "connection_at_risk",
    "booking_imported",
    "settle_up",
    "document_expiring",
    "poll_closed",
    "trip_invite",
    "poll_started",
    "check_in",
    "time_to_leave",
    "lodging_check_out",
    "member_joined",
)

REMINDER_KINDS = ("check_in", "time_to_leave", "lodging_check_out")

# Push preference groups (the switches users see) and the kinds each one covers. Every kind is in
# exactly one group.
PUSH_KIND_GROUPS: dict[str, tuple[str, ...]] = {
    "train_status": (
        "transport_delay",
        "transport_cancelled",
        "platform_change",
        "connection_at_risk",
    ),
    "booking_import": ("booking_imported",),
    "settle_up": ("settle_up",),
    "document_expiry": ("document_expiring",),
    "poll_closed": ("poll_closed", "poll_started"),
    "trip_invite": ("trip_invite", "member_joined"),
    "reminders": REMINDER_KINDS,
}


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


class Notification(IdTimestampMixin, Base):
    """An in-app notification for one user, optionally about a trip. Online only, never synced.
    `payload` holds the ids and values needed to render it. `pushed_at` is set once Web Push has
    been sent; `push_attempts` and `next_push_at` drive the retry backoff of the delivery job.
    Deleted with its user or its trip."""

    __tablename__ = "notifications"
    __table_args__ = (
        Index("ix_notifications_user_id_created_at", "user_id", text("created_at DESC")),
        Index("ix_notifications_trip_id", "trip_id"),
        Index(
            "ix_notifications_unpushed_created_at",
            "created_at",
            postgresql_where=text("pushed_at IS NULL"),
        ),
        CheckConstraint(_in("kind", NOTIFICATION_KINDS), name="kind"),
        CheckConstraint("push_attempts >= 0", name="push_attempts_non_negative"),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    trip_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), default=None
    )
    kind: Mapped[str] = mapped_column(Text)
    payload: Mapped[dict[str, Any]] = mapped_column(
        JSONB, default=dict, server_default=text("'{}'::jsonb")
    )
    read_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    pushed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    push_attempts: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    next_push_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)


class PushSubscription(IdTimestampMixin, Base):
    """One browser or installed PWA that receives Web Push for a user. `endpoint` is unique
    across all users. `last_success_at` is the last successful push to this endpoint. Bound to
    the login session that subscribed it: signing out, 'sign out everywhere' or an expired
    session deletes the row, so a signed-out browser stops getting that account's pushes.
    Deleted with its user or its session; expired endpoints (410) are deleted by the delivery
    job."""

    __tablename__ = "push_subscriptions"
    __table_args__ = (
        UniqueConstraint("endpoint", name="uq_push_subscriptions_endpoint"),
        Index("ix_push_subscriptions_user_id", "user_id"),
        Index("ix_push_subscriptions_session_id", "session_id"),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("sessions.id", ondelete="CASCADE"))
    endpoint: Mapped[str] = mapped_column(Text)
    p256dh: Mapped[str] = mapped_column(Text)
    auth: Mapped[str] = mapped_column(Text)
    user_agent: Mapped[str | None] = mapped_column(Text, default=None)
    last_success_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)


class NativePushSubscription(IdTimestampMixin, Base):
    """One installed Capacitor app (FCM token on Android, APNs device token on iOS) that receives
    native push for a user. Bound to the login session of that device: signing out or an expired
    session deletes the row. `token` is unique across users and never logged or returned.
    Deleted with its user or its session."""

    __tablename__ = "native_push_subscriptions"
    __table_args__ = (
        UniqueConstraint("token", name="uq_native_push_subscriptions_token"),
        Index("ix_native_push_subscriptions_user_id", "user_id"),
        CheckConstraint(_in("platform", ("android", "ios")), name="platform"),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    session_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("sessions.id", ondelete="CASCADE"))
    platform: Mapped[str] = mapped_column(Text)
    token: Mapped[str] = mapped_column(Text)
    last_success_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)


class PushMute(IdTimestampMixin, Base):
    """A push kind group a user turned off (only muted groups are stored; no row = push on).
    The in-app notification is created regardless. Deleted with its user."""

    __tablename__ = "notification_push_mutes"
    __table_args__ = (
        UniqueConstraint("user_id", "kind_group", name="uq_notification_push_mutes_user_group"),
        CheckConstraint(_in("kind_group", tuple(PUSH_KIND_GROUPS)), name="kind_group"),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    kind_group: Mapped[str] = mapped_column(Text)


class ReminderLedger(Base):
    """One on-trip reminder already created for a user: the worker inserts a row before it
    notifies, so a reminder is never sent twice. `subject_id` is the booking or lodging id with
    no foreign key, so the row outlives soft and hard deletes of its subject. Never synced, no
    API. Deleted with its user or its trip."""

    __tablename__ = "reminder_ledger"
    __table_args__ = (
        UniqueConstraint(
            "kind", "subject_id", "user_id", "due_at", name="uq_reminder_ledger_reminder"
        ),
        Index("ix_reminder_ledger_user_id", "user_id"),
        Index("ix_reminder_ledger_trip_id", "trip_id"),
        CheckConstraint(_in("kind", REMINDER_KINDS), name="kind"),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    kind: Mapped[str] = mapped_column(Text)
    subject_id: Mapped[uuid.UUID] = mapped_column()
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    trip_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("trips.id", ondelete="CASCADE"))
    due_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
