"""checklist_items: separate position spaces for shared and private items

Positions were one sequence per trip over all live items, so a member's private item left gaps in
everybody else's list and its writes renumbered shared rows. Now shared items keep one sequence per
trip and private items one sequence per (trip, owner). Existing live rows are resequenced 0..n-1 in
their space (keeping the old relative order); changed rows get a version bump so clients pull them.

Revision ID: 0053
Revises: 0052
Create Date: 2026-11-29
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0053"
down_revision: str | None = "0052"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

SHARED = "uq_checklist_items_trip_id_position"
PRIVATE = "uq_checklist_items_private_position"


def upgrade() -> None:
    op.drop_index(SHARED, table_name="checklist_items")
    op.execute(
        """
        UPDATE checklist_items c
        SET position = r.n, version = c.version + 1, updated_at = now()
        FROM (
            SELECT id, row_number() OVER (
                PARTITION BY trip_id, private_user_id ORDER BY position, created_at, id
            ) - 1 AS n
            FROM checklist_items
            WHERE deleted_at IS NULL
        ) r
        WHERE c.id = r.id AND c.position <> r.n
        """
    )
    op.create_index(
        SHARED,
        "checklist_items",
        ["trip_id", "position"],
        unique=True,
        postgresql_where=sa.text("deleted_at IS NULL AND private_user_id IS NULL"),
    )
    op.create_index(
        PRIVATE,
        "checklist_items",
        ["trip_id", "private_user_id", "position"],
        unique=True,
        postgresql_where=sa.text("deleted_at IS NULL AND private_user_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index(PRIVATE, table_name="checklist_items")
    op.drop_index(SHARED, table_name="checklist_items")
    # One sequence per trip again: shared first, then each owner's private items.
    op.execute(
        """
        UPDATE checklist_items c
        SET position = r.n, version = c.version + 1, updated_at = now()
        FROM (
            SELECT id, row_number() OVER (
                PARTITION BY trip_id
                ORDER BY (private_user_id IS NOT NULL), private_user_id, position, created_at, id
            ) - 1 AS n
            FROM checklist_items
            WHERE deleted_at IS NULL
        ) r
        WHERE c.id = r.id AND c.position <> r.n
        """
    )
    op.create_index(
        SHARED,
        "checklist_items",
        ["trip_id", "position"],
        unique=True,
        postgresql_where=sa.text("deleted_at IS NULL"),
    )
