"""Trip journal: journal_entries (per-day notes), journal_photos and trip_tracks (GPX, one per day).

All three hang off a day and cascade with it. `author_user_id` and `uploader_user_id` are plain
FKs to users (ON DELETE SET NULL), not composite FKs to trip_members, so removing a member never
blocks on journal rows; the content stays and loses its author.

Entries are synced rows (SyncMixin). Photos and tracks are online-only (IdTimestampMixin).
Photo files live in storage under `storage_key` (EXIF stripped) with a `thumb_key` thumbnail.
"""

import uuid
from datetime import datetime

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    DateTime,
    ForeignKey,
    Index,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, IdTimestampMixin, SyncMixin
from rumbo.trips.models import GeographyLineString

PHOTO_CONTENT_TYPES = ("image/jpeg", "image/png", "image/webp")
TRACK_SOURCES = ("gpx",)


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


class JournalEntry(SyncMixin, Base):
    __tablename__ = "journal_entries"
    __table_args__ = (Index("ix_journal_entries_day_id", "day_id"),)

    day_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("days.id", ondelete="CASCADE"))
    author_user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), default=None
    )
    text: Mapped[str] = mapped_column(Text)


class JournalPhoto(IdTimestampMixin, Base):
    __tablename__ = "journal_photos"
    __table_args__ = (
        Index("ix_journal_photos_day_id", "day_id"),
        Index("ix_journal_photos_uploader_user_id", "uploader_user_id"),
        CheckConstraint(_in("content_type", PHOTO_CONTENT_TYPES), name="content_type"),
        CheckConstraint("width > 0", name="width_positive"),
        CheckConstraint("height > 0", name="height_positive"),
    )

    day_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("days.id", ondelete="CASCADE"))
    uploader_user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), default=None
    )
    storage_key: Mapped[str] = mapped_column(Text, unique=True)
    thumb_key: Mapped[str] = mapped_column(Text, unique=True)
    width: Mapped[int]
    height: Mapped[int]
    taken_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    caption: Mapped[str | None] = mapped_column(Text, default=None)
    content_type: Mapped[str] = mapped_column(String(50))
    # Stored bytes of the photo and its thumbnail (storage quota); 0 for rows from before.
    size: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")


class TripTrack(IdTimestampMixin, Base):
    """The GPX track imported for a day. One per day; it replaces the planned route in the story."""

    __tablename__ = "trip_tracks"
    __table_args__ = (
        UniqueConstraint("day_id", name="uq_trip_tracks_day_id"),
        CheckConstraint(_in("source", TRACK_SOURCES), name="source"),
        CheckConstraint("point_count >= 2", name="point_count"),
    )

    day_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("days.id", ondelete="CASCADE"))
    geometry: Mapped[list[tuple[float, float]]] = mapped_column(GeographyLineString())
    point_count: Mapped[int]
    source: Mapped[str] = mapped_column(String(10), default="gpx", server_default="gpx")
