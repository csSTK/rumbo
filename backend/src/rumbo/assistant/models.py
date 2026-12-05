import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, IdTimestampMixin

MESSAGE_ROLES = ("user", "assistant", "tool")
PROPOSAL_STATUSES = ("pending", "confirmed", "rejected")


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


class ChatSession(IdTimestampMixin, Base):
    """One private AI chat per user and trip. Not synced (online-only)."""

    __tablename__ = "chat_sessions"
    __table_args__ = (Index("ix_chat_sessions_trip_id_user_id", "trip_id", "user_id"),)

    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    trip_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("trips.id", ondelete="CASCADE"))
    title: Mapped[str | None] = mapped_column(Text, default=None)
    last_message_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    # Lease of the chat turn in flight (set while a turn streams, NULL otherwise; an old value
    # is a crashed turn). See `service.begin_turn`.
    turn_started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    # Owner of that lease: only the turn holding this token may release it.
    turn_token: Mapped[uuid.UUID | None] = mapped_column(default=None)


class ChatMessage(Base):
    """Append-only: `content` holds the provider-neutral blocks as sent to / received from the
    API. Only `proposal_status` may change (pending -> confirmed | rejected, once)."""

    __tablename__ = "chat_messages"
    __table_args__ = (
        UniqueConstraint("session_id", "position", name="uq_chat_messages_session_id_position"),
        CheckConstraint(_in("role", MESSAGE_ROLES), name="role"),
        CheckConstraint(
            "(proposal IS NULL) = (proposal_status IS NULL) AND "
            f"(proposal_status IS NULL OR {_in('proposal_status', PROPOSAL_STATUSES)})",
            name="proposal_status",
        ),
    )

    id: Mapped[uuid.UUID] = mapped_column(primary_key=True, default=uuid.uuid4)
    session_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("chat_sessions.id", ondelete="CASCADE")
    )
    position: Mapped[int] = mapped_column(Integer)
    role: Mapped[str] = mapped_column(String(10))
    content: Mapped[list[dict[str, Any]]] = mapped_column(JSONB)
    proposal: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True), default=None)
    proposal_status: Mapped[str | None] = mapped_column(String(10), default=None)
    # Set when a confirm applies some ops of the proposal: {op_indexes, undo, days}. NULL otherwise.
    proposal_applied: Mapped[dict[str, Any] | None] = mapped_column(
        JSONB(none_as_null=True), default=None
    )
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
