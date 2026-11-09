"""planner_runs table

Revision ID: 0007
Revises: 0006
Create Date: 2026-11-09
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "0007"
down_revision: str | None = "0006"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "planner_runs",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("created_by_user_id", sa.Uuid(), nullable=True),
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("status", sa.Text(), nullable=False),
        sa.Column("prompt", sa.Text(), nullable=False),
        sa.Column("proposal", JSONB(none_as_null=True), nullable=True),
        sa.Column("model", sa.Text(), nullable=True),
        sa.Column("error", sa.Text(), nullable=True),
        sa.Column("applied_days", JSONB(), nullable=False, server_default="[]"),
        sa.PrimaryKeyConstraint("id", name="pk_planner_runs"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_planner_runs_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["created_by_user_id"],
            ["users.id"],
            name="fk_planner_runs_created_by_user_id_users",
            ondelete="SET NULL",
        ),
        sa.CheckConstraint(
            "kind IN ('draft', 'feasibility', 'reflow')", name="ck_planner_runs_kind"
        ),
        sa.CheckConstraint(
            "status IN ('running', 'proposed', 'applied', 'discarded', 'failed')",
            name="ck_planner_runs_status",
        ),
    )
    op.create_index("ix_planner_runs_trip_id_created_at", "planner_runs", ["trip_id", "created_at"])


def downgrade() -> None:
    op.drop_table("planner_runs")
