"""checklist_items.private_user_id: private personal packing items

A private item belongs to one trip member and is always assigned to them. The owner must be a
member of the same trip (composite FK like the assignee FK, deferrable). Existing items stay
shared (NULL).

Revision ID: 0047
Revises: 0046
Create Date: 2026-11-21
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0047"
down_revision: str | None = "0046"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

FK = "fk_checklist_items_trip_id_private_user_id_trip_members"
CK = "private_is_assigned"  # the naming convention adds the ck_checklist_items_ prefix
IX = "ix_checklist_items_trip_id_private_user_id"


def upgrade() -> None:
    op.add_column(
        "checklist_items",
        sa.Column("private_user_id", postgresql.UUID(as_uuid=True), nullable=True),
    )
    op.create_foreign_key(
        FK,
        "checklist_items",
        "trip_members",
        ["trip_id", "private_user_id"],
        ["trip_id", "user_id"],
        deferrable=True,
        initially="IMMEDIATE",
    )
    op.create_check_constraint(
        CK,
        "checklist_items",
        "private_user_id IS NULL OR (assignee_user_id IS NOT NULL "
        "AND assignee_user_id = private_user_id)",
    )
    op.create_index(IX, "checklist_items", ["trip_id", "private_user_id"])


def downgrade() -> None:
    op.drop_index(IX, table_name="checklist_items")
    op.drop_constraint(CK, "checklist_items", type_="check")
    op.drop_constraint(FK, "checklist_items", type_="foreignkey")
    op.drop_column("checklist_items", "private_user_id")
