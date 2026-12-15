"""trip_templates: reusable trip skeletons owned by one user

`payload` is the versioned snapshot JSON. Deleted with the owner; `source_trip_id` is set NULL
when the source trip is deleted. Not a synced table (no version / deleted_at).

Revision ID: 0067
Revises: 0066
Create Date: 2026-12-07
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0067"
down_revision: str | None = "0066"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "trip_templates",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("owner_user_id", sa.Uuid(), nullable=False),
        sa.Column("title", sa.String(length=200), nullable=False),
        sa.Column("description", sa.Text(), nullable=True),
        sa.Column("travel_style", sa.String(length=20), nullable=False),
        sa.Column("day_count", sa.Integer(), nullable=False),
        sa.Column("schema_version", sa.Integer(), nullable=False),
        sa.Column("payload", postgresql.JSONB(astext_type=sa.Text()), nullable=False),
        sa.Column("source_trip_id", sa.Uuid(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_trip_templates"),
        sa.ForeignKeyConstraint(
            ["owner_user_id"],
            ["users.id"],
            name="fk_trip_templates_owner_user_id_users",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["source_trip_id"],
            ["trips.id"],
            name="fk_trip_templates_source_trip_id_trips",
            ondelete="SET NULL",
        ),
        sa.CheckConstraint("char_length(title) BETWEEN 1 AND 200", name="title_length"),
        sa.CheckConstraint(
            "description IS NULL OR char_length(description) <= 2000", name="description_length"
        ),
        sa.CheckConstraint(
            "travel_style IN ('road_trip', 'backpacking', 'city_trip')", name="travel_style"
        ),
        sa.CheckConstraint("day_count >= 0", name="day_count"),
    )
    op.create_index("ix_trip_templates_owner_user_id", "trip_templates", ["owner_user_id"])


def downgrade() -> None:
    op.drop_index("ix_trip_templates_owner_user_id", table_name="trip_templates")
    op.drop_table("trip_templates")
