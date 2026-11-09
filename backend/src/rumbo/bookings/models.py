import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import CheckConstraint, DateTime, ForeignKey, String, Text, text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, SyncMixin

BOOKING_TYPES = (
    "accommodation",
    "campsite",
    "flight",
    "train",
    "bus",
    "ferry",
    "car_rental",
    "activity",
    "other",
)
BOOKING_SOURCES = ("manual", "email")


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


class Booking(SyncMixin, Base):
    __tablename__ = "bookings"
    __table_args__ = (
        CheckConstraint(_in("type", BOOKING_TYPES), name="type"),
        CheckConstraint(_in("source", BOOKING_SOURCES), name="source"),
        CheckConstraint(
            "(price_minor IS NULL) = (currency IS NULL)", name="price_and_currency_together"
        ),
        CheckConstraint("price_minor IS NULL OR price_minor >= 0", name="price_minor"),
        CheckConstraint(
            "starts_at IS NULL OR ends_at IS NULL OR ends_at >= starts_at", name="ends_after_starts"
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), index=True
    )
    stop_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("stops.id", ondelete="SET NULL"), default=None, index=True
    )
    type: Mapped[str] = mapped_column(String(20))
    provider: Mapped[str | None] = mapped_column(String(200), default=None)
    confirmation_code: Mapped[str | None] = mapped_column(String(100), default=None)
    starts_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    ends_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    start_place_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("places.id"), default=None, index=True
    )
    end_place_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("places.id"), default=None, index=True
    )
    price_minor: Mapped[int | None] = mapped_column(default=None)
    currency: Mapped[str | None] = mapped_column(String(3), default=None)
    details: Mapped[dict[str, Any]] = mapped_column(
        JSONB, default=dict, server_default=text("'{}'::jsonb")
    )
    # Object-storage key, not a public URL (DATA_MODEL calls it `attachment_url`): tickets and QR
    # codes are private, so the API hands out short-lived signed URLs for this key.
    attachment_key: Mapped[str | None] = mapped_column(Text, default=None)
    source: Mapped[str] = mapped_column(String(10), default="manual", server_default="manual")
    # Becomes an FK to inbound_emails.id when the email-import epic adds that table.
    inbound_email_id: Mapped[uuid.UUID | None] = mapped_column(default=None)
