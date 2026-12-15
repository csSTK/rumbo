import secrets
import uuid
from datetime import datetime

from sqlalchemy import CHAR, CheckConstraint, DateTime, ForeignKey, Integer, String, func, true
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, IdTimestampMixin


def new_inbox_token() -> str:
    return secrets.token_urlsafe(16)


class User(IdTimestampMixin, Base):
    __tablename__ = "users"
    __table_args__ = (CheckConstraint("home_country ~ '^[A-Z]{2}$'", name="home_country"),)

    email: Mapped[str] = mapped_column(String(320), unique=True)
    display_name: Mapped[str] = mapped_column(String(100), default="", server_default="")
    home_currency: Mapped[str] = mapped_column(String(3), default="EUR", server_default="EUR")
    # Optional ISO 3166-1 alpha-2 home country, uppercase; NULL = not set.
    home_country: Mapped[str | None] = mapped_column(CHAR(2), default=None)
    locale: Mapped[str] = mapped_column(String(10), default="en", server_default="en")
    locale_auto: Mapped[bool] = mapped_column(default=True, server_default=true())
    theme: Mapped[str] = mapped_column(String(10), default="system", server_default="system")
    inbox_token: Mapped[str] = mapped_column(String(64), unique=True, default=new_inbox_token)


class MagicLinkToken(IdTimestampMixin, Base):
    """A login link. Only the SHA-256 hash of the emailed token is stored."""

    __tablename__ = "magic_link_tokens"
    __table_args__ = (
        CheckConstraint("user_id IS NOT NULL OR email IS NOT NULL", name="user_or_email"),
    )

    # Links requested for an address without an account have no user yet: the account is created
    # when the link is used (`email`). Links issued before that change carry `user_id` only.
    user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True, default=None
    )
    email: Mapped[str | None] = mapped_column(String(320), default=None)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)

    # Device binding: the SHA-256 of the nonce cookie set on the requesting browser, a coarse label
    # of that browser, and an optional 6-digit code (hash only) to sign in on the requesting device
    # when the link is opened elsewhere. All unset on links issued before this existed.
    nonce_hash: Mapped[str | None] = mapped_column(String(64), index=True, default=None)
    device_hint: Mapped[str | None] = mapped_column(String(80), default=None)
    code_hash: Mapped[str | None] = mapped_column(String(64), default=None)
    code_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    code_attempts: Mapped[int] = mapped_column(Integer, default=0, server_default="0")


class Session(IdTimestampMixin, Base):
    """A login session. Only the SHA-256 hash of the cookie value is stored."""

    __tablename__ = "sessions"

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    session_hash: Mapped[str] = mapped_column(String(64), unique=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    last_seen_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
