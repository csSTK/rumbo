"""checklist_items table (shared packing list; assignee is a trip member, checker a plain user FK)

Revision ID: 0030
Revises: 0029
Create Date: 2026-11-14
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0030"
down_revision: str | None = "0029"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)
_MEMBERS = ["trip_members.trip_id", "trip_members.user_id"]


def upgrade() -> None:
    op.create_table(
        "checklist_items",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("title", sa.String(length=200), nullable=False),
        sa.Column("category", sa.String(length=50), nullable=True),
        sa.Column("assignee_user_id", sa.Uuid(), nullable=True),
        sa.Column("checked_at", _TS, nullable=True),
        sa.Column("checked_by_user_id", sa.Uuid(), nullable=True),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_checklist_items"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_checklist_items_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["trip_id", "assignee_user_id"],
            _MEMBERS,
            name="fk_checklist_items_trip_id_assignee_user_id_trip_members",
            deferrable=True,
            initially="IMMEDIATE",
        ),
        sa.ForeignKeyConstraint(
            ["checked_by_user_id"],
            ["users.id"],
            name="fk_checklist_items_checked_by_user_id_users",
            ondelete="SET NULL",
        ),
        # Short names: the naming convention adds the ck_checklist_items_ prefix.
        sa.CheckConstraint("position >= 0", name="position"),
        sa.CheckConstraint(
            "checked_by_user_id IS NULL OR checked_at IS NOT NULL",
            name="checked_by_needs_checked_at",
        ),
    )
    op.create_index("ix_checklist_items_trip_id", "checklist_items", ["trip_id"])
    op.create_index(
        "uq_checklist_items_trip_id_position",
        "checklist_items",
        ["trip_id", "position"],
        unique=True,
        postgresql_where=sa.text("deleted_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index("uq_checklist_items_trip_id_position", table_name="checklist_items")
    op.drop_index("ix_checklist_items_trip_id", table_name="checklist_items")
    op.drop_table("checklist_items")
