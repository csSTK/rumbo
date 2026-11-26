"""wishlist_items: places saved for a trip before they are planned

One row per saved place of a trip. `position` orders the list (partial unique over live rows, so a
soft-deleted item frees its position). `note` is capped at 2000 characters and `category` at 50.
`added_by_user_id` is set NULL when the adding user is deleted.

Revision ID: 0049
Revises: 0048
Create Date: 2026-11-26
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0049"
down_revision: str | None = "0048"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "wishlist_items",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("place_id", sa.Uuid(), nullable=False),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("category", sa.String(length=50), nullable=True),
        sa.Column("added_by_user_id", sa.Uuid(), nullable=True),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_wishlist_items"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_wishlist_items_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["place_id"], ["places.id"], name="fk_wishlist_items_place_id_places"
        ),
        sa.ForeignKeyConstraint(
            ["added_by_user_id"],
            ["users.id"],
            name="fk_wishlist_items_added_by_user_id_users",
            ondelete="SET NULL",
        ),
        sa.CheckConstraint("position >= 0", name="position"),
        sa.CheckConstraint("note IS NULL OR char_length(note) <= 2000", name="note_length"),
        sa.CheckConstraint(
            "category IS NULL OR char_length(category) <= 50",
            name="category_length",
        ),
    )
    op.create_index("ix_wishlist_items_trip_id", "wishlist_items", ["trip_id"])
    op.create_index(
        "uq_wishlist_items_trip_id_position",
        "wishlist_items",
        ["trip_id", "position"],
        unique=True,
        postgresql_where=sa.text("deleted_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index("uq_wishlist_items_trip_id_position", table_name="wishlist_items")
    op.drop_index("ix_wishlist_items_trip_id", table_name="wishlist_items")
    op.drop_table("wishlist_items")
