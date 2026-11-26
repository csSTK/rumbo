"""Wishlist: wishlist_items (places a trip saved for later, not yet planned into a day).

`position` orders the items within a trip (partial unique over live rows, so a soft-deleted item
frees its position), the same pattern as checklist items.

`place_id` is a plain FK to places (NO ACTION, like lodgings): a saved place is shared cache data.
`added_by_user_id` is a plain FK to users (ON DELETE SET NULL): the item stays on the list when the
member who saved it leaves the trip.

Sync: WishlistItem is a synced row (SyncMixin).
"""

import uuid

from sqlalchemy import CheckConstraint, ForeignKey, Index, String, Text, text
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, SyncMixin


class WishlistItem(SyncMixin, Base):
    __tablename__ = "wishlist_items"
    __table_args__ = (
        CheckConstraint("position >= 0", name="position"),
        CheckConstraint("note IS NULL OR char_length(note) <= 2000", name="note_length"),
        CheckConstraint("category IS NULL OR char_length(category) <= 50", name="category_length"),
        # Soft-deleted items free their position again.
        Index(
            "uq_wishlist_items_trip_id_position",
            "trip_id",
            "position",
            unique=True,
            postgresql_where=text("deleted_at IS NULL"),
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), index=True
    )
    place_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("places.id"))
    note: Mapped[str | None] = mapped_column(Text, default=None)
    category: Mapped[str | None] = mapped_column(String(50), default=None)
    added_by_user_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("users.id", ondelete="SET NULL"), default=None
    )
    position: Mapped[int]
