import secrets
import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String, func
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, IdTimestampMixin


def new_inbox_token() -> str:
    return secrets.token_urlsafe(16)


class User(IdTimestampMixin, Base):
    __tablename__ = "users"

    email: Mapped[str] = mapped_column(String(320), unique=True)
    display_name: Mapped[str] = mapped_column(String(100), default="", server_default="")
    home_currency: Mapped[str] = mapped_column(String(3), default="EUR", server_default="EUR")
    locale: Mapped[str] = mapped_column(String(10), default="en", server_default="en")
    theme: Mapped[str] = mapped_column(String(10), default="system", server_default="system")
    inbox_token: Mapped[str] = mapped_column(String(64), unique=True, default=new_inbox_token)


class MagicLinkToken(IdTimestampMixin, Base):
    """A login link. Only the SHA-256 hash of the emailed token is stored."""

    __tablename__ = "magic_link_tokens"

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    used_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)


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
