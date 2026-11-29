"""Shared packing list: checklist_items (one row per item of a trip's list).

`position` orders the items within one position space: the shared items of a trip, or the private
items of one owner in a trip (two partial unique indexes over live rows, so a soft-deleted item
frees its position). Private writes never renumber shared rows or other members' items.

The assignee must be a trip member: composite FK `(trip_id, assignee_user_id) -> trip_members`, the
same pattern as the budget tables. It uses the default NO ACTION, so removing a member who is still
assigned fails at DB level until the service clears `assignee_user_id`. Deleting a whole trip still
cascades.

`checked_by_user_id` is a plain FK to users (ON DELETE SET NULL): checked items are shared state, so
removing the member who checked an item leaves it checked with no checker. Checker membership is
validated by the service.

`private_user_id` marks a private personal item: composite FK `(trip_id, private_user_id) ->
trip_members` (same NO ACTION behaviour as the assignee) and CHECK `private_is_assigned`
(a private item must have an assignee equal to its owner). NULL means shared.

`ever_shared` is true once an item has been visible to the other members (created shared or switched
to shared) and never goes back. Only such an item sends them a tombstone when it turns private or
changes while private; a never-shared private item stays invisible to them. Server-set only.

Sync: ChecklistItem is a synced row (SyncMixin).
"""

import uuid
from datetime import datetime

from sqlalchemy import (
    CheckConstraint,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    String,
    false,
    text,
)
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, SyncMixin


class ChecklistItem(SyncMixin, Base):
    __tablename__ = "checklist_items"
    __table_args__ = (
        CheckConstraint("position >= 0", name="position"),
        CheckConstraint("quantity IS NULL OR (quantity >= 1 AND quantity <= 999)", name="quantity"),
        # A checker is only recorded for a checked item (a checked item may lose its checker).
        CheckConstraint(
            "checked_by_user_id IS NULL OR checked_at IS NOT NULL",
            name="checked_by_needs_checked_at",
        ),
        # A private item is always assigned to its owner.
        CheckConstraint(
            "private_user_id IS NULL OR "
            "(assignee_user_id IS NOT NULL AND assignee_user_id = private_user_id)",
            name="private_is_assigned",
        ),
        ForeignKeyConstraint(
            ["trip_id", "private_user_id"],
            ["trip_members.trip_id", "trip_members.user_id"],
            name="fk_checklist_items_trip_id_private_user_id_trip_members",
            deferrable=True,
            initially="IMMEDIATE",
        ),
        Index("ix_checklist_items_trip_id_private_user_id", "trip_id", "private_user_id"),
        ForeignKeyConstraint(
            ["trip_id", "assignee_user_id"],
            ["trip_members.trip_id", "trip_members.user_id"],
            name="fk_checklist_items_trip_id_assignee_user_id_trip_members",
            deferrable=True,
            initially="IMMEDIATE",
        ),
        # Soft-deleted items free their position again; shared and per-owner private sequences.
        Index(
            "uq_checklist_items_trip_id_position",
            "trip_id",
            "position",
            unique=True,
            postgresql_where=text("deleted_at IS NULL AND private_user_id IS NULL"),
        ),
        Index(
            "uq_checklist_items_private_position",
            "trip_id",
            "private_user_id",
            "position",
            unique=True,
            postgresql_where=text("deleted_at IS NULL AND private_user_id IS NOT NULL"),
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), index=True
    )
    title: Mapped[str] = mapped_column(String(200))
    category: Mapped[str | None] = mapped_column(String(50), default=None)
    assignee_user_id: Mapped[uuid.UUID | None] = mapped_column(default=None)
    # Set: a private item of this member (always assigned to them); NULL: shared with the trip.
    private_user_id: Mapped[uuid.UUID | None] = mapped_column(default=None)
    ever_shared: Mapped[bool] = mapped_column(default=False, server_default=false())
    checked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    checked_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), default=None
    )
    position: Mapped[int]
    quantity: Mapped[int | None] = mapped_column(default=None)
