"""Calendar sync tables: one connected calendar account per user and short-lived OAuth states.

Neither table is trip data: no sync columns, never synced, exported or sent to AI. Secrets
(Google tokens, the CalDAV password, the PKCE code verifier) are stored only as `SecretCipher`
tokens; `hint` is display-only and never secret.
"""

import uuid
from datetime import datetime

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    Integer,
    String,
    Text,
    UniqueConstraint,
    func,
)
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, IdTimestampMixin

PROVIDERS = ("google", "caldav")
ACCOUNT_STATUSES = ("active", "reconnect_needed", "disconnecting")


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


class CalendarAccount(IdTimestampMixin, Base):
    """A user's connected external calendar (one per user)."""

    __tablename__ = "calendar_accounts"
    __table_args__ = (
        UniqueConstraint("user_id", name="uq_calendar_accounts_user_id"),
        CheckConstraint(_in("provider", PROVIDERS), name="provider"),
        CheckConstraint(_in("status", ACCOUNT_STATUSES), name="status"),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE", name="fk_calendar_accounts_user_id_users")
    )
    provider: Mapped[str] = mapped_column(String(16))
    # SecretCipher token: Google refresh/access token + expiry, or the CalDAV password.
    credentials_encrypted: Mapped[str] = mapped_column(Text)
    # Display only (account email or 'user@host'); never secret.
    hint: Mapped[str] = mapped_column(Text)
    caldav_url: Mapped[str | None] = mapped_column(Text, default=None)
    caldav_username: Mapped[str | None] = mapped_column(Text, default=None)
    status: Mapped[str] = mapped_column(String(24), default="active", server_default="active")
    next_allowed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    failure_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")


class CalendarOAuthState(Base):
    """One OAuth connect attempt, bound to the starting session. Only the state's hash is stored."""

    __tablename__ = "calendar_oauth_states"

    state_hash: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE", name="fk_calendar_oauth_states_user_id_users"),
        index=True,
    )
    # SHA-256 of the session cookie value that started the flow.
    session_hash: Mapped[str] = mapped_column(String(64))
    # SecretCipher token of the PKCE code verifier.
    code_verifier_encrypted: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
