"""planner_runs.day_id: the day a reflow run fixes (also while running or failed)

Revision ID: 0038
Revises: 0037
Create Date: 2026-11-18
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0038"
down_revision: str | None = "0037"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("planner_runs", sa.Column("day_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "planner_runs_day_id_fkey", "planner_runs", "days", ["day_id"], ["id"], ondelete="SET NULL"
    )


def downgrade() -> None:
    op.drop_constraint("planner_runs_day_id_fkey", "planner_runs", type_="foreignkey")
    op.drop_column("planner_runs", "day_id")
