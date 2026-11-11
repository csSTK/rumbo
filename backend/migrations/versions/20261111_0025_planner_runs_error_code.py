"""planner_runs.error_code: machine-readable failure reason next to the error text

Revision ID: 0025
Revises: 0024
Create Date: 2026-11-11
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0025"
down_revision: str | None = "0024"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("planner_runs", sa.Column("error_code", sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column("planner_runs", "error_code")
