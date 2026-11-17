"""Private planning notes: one table, visible only to the author (never shared, copied, sent to
the assistant/planner or shown in the story).

A note targets the trip (day_id and stop_id both NULL), a day or a stop (at most one of them).
Each author has at most one live note per target (partial unique indexes over live rows, so a
soft-deleted note frees the target).

`author_user_id` is a plain FK to users with ON DELETE CASCADE: deleting a user deletes their
notes. Removing a member deletes their notes through `notes.service`. Day and stop FKs cascade
for hard deletes; the soft deletes of days and stops tombstone the notes in `notes.service` so the
author's devices learn about it through sync.

Sync: PrivateNote is a synced row (SyncMixin); pulls and writes are scoped to the author.
"""

import uuid

from sqlalchemy import CheckConstraint, ForeignKey, Index, Text, text
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, SyncMixin

NOTE_TEXT_MAX = 20000


class PrivateNote(SyncMixin, Base):
    __tablename__ = "private_notes"
    __table_args__ = (
        CheckConstraint("day_id IS NULL OR stop_id IS NULL", name="single_target"),
        Index(
            "uq_private_notes_author_trip",
            "author_user_id",
            "trip_id",
            unique=True,
            postgresql_where=text("day_id IS NULL AND stop_id IS NULL AND deleted_at IS NULL"),
        ),
        Index(
            "uq_private_notes_author_day",
            "author_user_id",
            "day_id",
            unique=True,
            postgresql_where=text("day_id IS NOT NULL AND deleted_at IS NULL"),
        ),
        Index(
            "uq_private_notes_author_stop",
            "author_user_id",
            "stop_id",
            unique=True,
            postgresql_where=text("stop_id IS NOT NULL AND deleted_at IS NULL"),
        ),
        Index("ix_private_notes_trip_id", "trip_id"),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("trips.id", ondelete="CASCADE"))
    author_user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"))
    day_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("days.id", ondelete="CASCADE"), default=None
    )
    stop_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("stops.id", ondelete="CASCADE"), default=None
    )
    text: Mapped[str] = mapped_column(Text)
