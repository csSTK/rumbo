"""trip_calendar_links: stored error and back-off

A link whose calendar is gone or whose provider keeps failing used to be skipped silently and
retried every minute forever. `error_code` (calendar_gone | provider_error) is shown in the trip
sheet, `failure_count` grows the wait and `next_allowed_at` keeps the push and pull jobs from
calling the provider again before it. All three are NULL on every existing link (no backfill):
nothing was recorded before.

Revision ID: 0084
Revises: 0083
Create Date: 2026-12-24
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0084"
down_revision: str | None = "0083"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("trip_calendar_links", sa.Column("error_code", sa.String(24), nullable=True))
    op.add_column("trip_calendar_links", sa.Column("failure_count", sa.Integer(), nullable=True))
    op.add_column(
        "trip_calendar_links",
        sa.Column("next_allowed_at", sa.DateTime(timezone=True), nullable=True),
    )
    op.create_check_constraint(
        "error_code",
        "trip_calendar_links",
        "error_code IS NULL OR error_code IN ('calendar_gone', 'provider_error')",
    )


def downgrade() -> None:
    op.drop_constraint("error_code", "trip_calendar_links", type_="check")
    op.drop_column("trip_calendar_links", "next_allowed_at")
    op.drop_column("trip_calendar_links", "failure_count")
    op.drop_column("trip_calendar_links", "error_code")
