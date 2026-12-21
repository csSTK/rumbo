import uuid
from datetime import date, datetime
from typing import Any

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    Date,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    String,
    Text,
    UniqueConstraint,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column, relationship

from rumbo.common.db import Base, IdTimestampMixin, SyncMixin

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
BOOKING_SOURCES = ("manual", "email", "file")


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
        # Target of the travellers' (booking_id, trip_id) FK, so a row can't name another trip.
        UniqueConstraint("id", "trip_id", name="uq_bookings_id_trip_id"),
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
    # IANA zone the booking's times are local to; groups it by trip day for viewers in any zone.
    # Defaulted from the linked place on create; null = unknown (clients fall back to their zone).
    timezone: Mapped[str | None] = mapped_column(String(64), default=None)
    price_minor: Mapped[int | None] = mapped_column(default=None)
    currency: Mapped[str | None] = mapped_column(String(3), default=None)
    details: Mapped[dict[str, Any]] = mapped_column(
        JSONB, default=dict, server_default=text("'{}'::jsonb")
    )
    # Object-storage key, not a public URL: the file is only served to trip members through the
    # authenticated attachment endpoint; the key never leaves the server (clients see
    # has_attachment).
    attachment_key: Mapped[str | None] = mapped_column(Text, default=None)
    # Bumped whenever the attachment is set, replaced or removed (not on other edits), so offline
    # clients refetch a ticket only when its bytes changed.
    attachment_version: Mapped[int] = mapped_column(default=0, server_default="0")
    # Stored size in bytes and the user who uploaded it (whose storage quota it counts against);
    # both are null without an attachment (and for files stored before the quota existed).
    attachment_size: Mapped[int | None] = mapped_column(BigInteger, default=None)
    attachment_user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), default=None, index=True
    )
    source: Mapped[str] = mapped_column(String(10), default="manual", server_default="manual")
    # Set when the booking was confirmed from an inbound email; deleting the email row only
    # clears this link.
    inbound_email_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("inbound_emails.id", ondelete="SET NULL"), default=None, index=True
    )
    # Read-only view of the traveller rows; writes go through explicit statements in the service.
    travellers: Mapped[list[BookingTraveller]] = relationship(
        "BookingTraveller",
        primaryjoin="Booking.id == foreign(BookingTraveller.booking_id)",
        order_by="BookingTraveller.user_id",
        viewonly=True,
        lazy="selectin",
    )

    @property
    def traveller_ids(self) -> list[uuid.UUID]:
        return [t.user_id for t in self.travellers]


class BookingTraveller(Base):
    """Who a booking is for; no rows = everyone. Synced as part of its booking (no version of its
    own): any change bumps the booking's `version`, and the booking row carries `traveller_ids`.
    "Members only" is a composite FK to trip_members (default NO ACTION, DEFERRABLE INITIALLY
    IMMEDIATE, the same convention as the budget FKs). Any hard delete of a whole trip must run
    `SET CONSTRAINTS ALL DEFERRED` before the delete or delete these rows first; removing a member
    clears their rows first (`bookings.service.clear_travellers`)."""

    __tablename__ = "booking_travellers"
    __table_args__ = (
        ForeignKeyConstraint(
            ["booking_id", "trip_id"],
            ["bookings.id", "bookings.trip_id"],
            name="fk_booking_travellers_booking_id_bookings",
            ondelete="CASCADE",
        ),
        ForeignKeyConstraint(
            ["trip_id", "user_id"],
            ["trip_members.trip_id", "trip_members.user_id"],
            name="fk_booking_travellers_trip_id_user_id_trip_members",
            deferrable=True,
            initially="IMMEDIATE",
        ),
    )

    booking_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(primary_key=True, index=True)
    trip_id: Mapped[uuid.UUID]


TRANSPORT_STATUSES = (
    "scheduled",
    "on_time",
    "delayed",
    "cancelled",
    "departed",
    "arrived",
    "diverted",
    "unknown",
)
TRANSPORT_PROVIDERS = ("db", "sbb")


class TransportStatus(SyncMixin, Base):
    """Live status of one train, bus, ferry or flight booking (current state, overwritten on each
    poll). Only booking types train/bus/ferry/flight get a row: enforced by the service, not the
    DB. `trip_id` duplicates the booking's trip so sync can scope it; the service sets it."""

    __tablename__ = "transport_status"
    __table_args__ = (
        CheckConstraint(_in("status", TRANSPORT_STATUSES), name="status"),
        CheckConstraint(_in("provider", TRANSPORT_PROVIDERS), name="provider"),
    )

    booking_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("bookings.id", ondelete="CASCADE"), unique=True
    )
    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), index=True
    )
    carrier_code: Mapped[str | None] = mapped_column(Text, default=None)
    service_number: Mapped[str | None] = mapped_column(Text, default=None)
    service_date: Mapped[date] = mapped_column(Date)
    status: Mapped[str] = mapped_column(String(20))
    scheduled_departure: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=None
    )
    scheduled_arrival: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=None
    )
    expected_departure: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=None
    )
    expected_arrival: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    departure_platform: Mapped[str | None] = mapped_column(Text, default=None)
    arrival_platform: Mapped[str | None] = mapped_column(Text, default=None)
    delay_minutes: Mapped[int | None] = mapped_column(default=None)
    provider: Mapped[str] = mapped_column(String(10))
    fetched_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    # Server-only poll pacing: when the provider was last asked (NULL: use fetched_at). Written
    # without bumping version/updated_at so an unchanged poll does not re-sync the row.
    checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    # Last state a notification was sent for (impact check), so the same change is not announced
    # twice.
    notified_status: Mapped[str | None] = mapped_column(String(20), default=None)
    notified_delay_minutes: Mapped[int | None] = mapped_column(default=None)


INBOUND_EMAIL_STATUSES = ("pending", "parsed", "needs_review", "failed", "ignored")
INBOUND_EMAIL_KINDS = ("email", "file")


class InboundEmail(IdTimestampMixin, Base):
    """A forwarded or polled booking email. Untrusted input: `extracted` is only a proposal the
    user confirms (needs_review -> Booking); it never becomes a booking by itself."""

    __tablename__ = "inbound_emails"
    __table_args__ = (
        CheckConstraint(_in("status", INBOUND_EMAIL_STATUSES), name="status"),
        CheckConstraint(_in("kind", INBOUND_EMAIL_KINDS), name="kind"),
        UniqueConstraint(
            "user_id", "message_id", "content_hash", name="uq_inbound_emails_user_message_id"
        ),
    )

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    # Message-ID header (or `sha256:<hex>` of the raw mail when it has none). Together with
    # `content_hash` the same mail is stored once per user even if the poller sees it twice; the
    # sender-controlled ID alone must not let a forged mail suppress a real one.
    message_id: Mapped[str | None] = mapped_column(Text, default=None)
    # sha256 hex of the raw mail; null on rows from before the column existed.
    content_hash: Mapped[str | None] = mapped_column(Text, default=None)
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    subject: Mapped[str] = mapped_column(Text, default="", server_default="")
    sender: Mapped[str] = mapped_column(Text, default="", server_default="")
    # Object-storage key of the raw mail, never the mail itself. Cleared (null) when the purge
    # job deleted the blob after the retention window; the row and its drafts stay.
    raw_object_key: Mapped[str | None] = mapped_column(Text, default=None)
    status: Mapped[str] = mapped_column(String(20), default="pending", server_default="pending")
    # 'email' (forwarded or polled mail) or 'file' (an uploaded PDF, image, .pkpass or .ics; the
    # raw bytes live under `raw_object_key`).
    kind: Mapped[str] = mapped_column(String(10), default="email", server_default="email")
    # File imports only: sanitised display name (max 200 chars), content type and byte size.
    file_name: Mapped[str | None] = mapped_column(Text, default=None)
    file_content_type: Mapped[str | None] = mapped_column(String(64), default=None)
    file_size: Mapped[int | None] = mapped_column(BigInteger, default=None)
    extracted: Mapped[dict[str, Any] | None] = mapped_column(JSONB, default=None)
    error: Mapped[str | None] = mapped_column(Text, default=None)
    # Extraction retry state: failed attempts so far and the earliest time of the next one.
    extraction_attempts: Mapped[int] = mapped_column(default=0, server_default="0")
    next_attempt_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
