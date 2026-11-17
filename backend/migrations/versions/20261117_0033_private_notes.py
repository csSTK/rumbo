"""private_notes (per-member planning notes on a trip, day or stop)

Revision ID: 0033
Revises: 0032
Create Date: 2026-11-17
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0033"
down_revision: str | None = "0032"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "private_notes",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("author_user_id", sa.Uuid(), nullable=False),
        sa.Column("day_id", sa.Uuid(), nullable=True),
        sa.Column("stop_id", sa.Uuid(), nullable=True),
        sa.Column("text", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_private_notes"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_private_notes_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["author_user_id"],
            ["users.id"],
            name="fk_private_notes_author_user_id_users",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["day_id"], ["days.id"], name="fk_private_notes_day_id_days", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["stop_id"], ["stops.id"], name="fk_private_notes_stop_id_stops", ondelete="CASCADE"
        ),
        # Short name: the naming convention adds the ck_private_notes_ prefix.
        sa.CheckConstraint("day_id IS NULL OR stop_id IS NULL", name="single_target"),
    )
    op.create_index("ix_private_notes_trip_id", "private_notes", ["trip_id"])
    op.create_index(
        "uq_private_notes_author_trip",
        "private_notes",
        ["author_user_id", "trip_id"],
        unique=True,
        postgresql_where=sa.text("day_id IS NULL AND stop_id IS NULL AND deleted_at IS NULL"),
    )
    op.create_index(
        "uq_private_notes_author_day",
        "private_notes",
        ["author_user_id", "day_id"],
        unique=True,
        postgresql_where=sa.text("day_id IS NOT NULL AND deleted_at IS NULL"),
    )
    op.create_index(
        "uq_private_notes_author_stop",
        "private_notes",
        ["author_user_id", "stop_id"],
        unique=True,
        postgresql_where=sa.text("stop_id IS NOT NULL AND deleted_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index("uq_private_notes_author_stop", table_name="private_notes")
    op.drop_index("uq_private_notes_author_day", table_name="private_notes")
    op.drop_index("uq_private_notes_author_trip", table_name="private_notes")
    op.drop_index("ix_private_notes_trip_id", table_name="private_notes")
    op.drop_table("private_notes")
