"""poll_options.position: the order the options were entered in

Options created together share created_at, so a (created_at, id) sort returned them in an
arbitrary order. Existing rows are ranked by (created_at, id) within their poll, the best the
old data allows.

Revision ID: 0022
Revises: 0021
Create Date: 2026-11-11
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0022"
down_revision: str | None = "0021"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "poll_options",
        sa.Column("position", sa.Integer(), server_default="0", nullable=False),
    )
    op.execute(
        "UPDATE poll_options o SET position = r.rn FROM ("
        "SELECT id, row_number() OVER (PARTITION BY poll_id ORDER BY created_at, id) - 1 AS rn "
        "FROM poll_options) r WHERE o.id = r.id"
    )


def downgrade() -> None:
    op.drop_column("poll_options", "position")
