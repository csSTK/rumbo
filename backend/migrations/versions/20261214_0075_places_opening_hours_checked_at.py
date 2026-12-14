"""places.opening_hours_checked_at: when the opening-hours fill last looked up a place without hours

Revision ID: 0075
Revises: 0074
Create Date: 2026-12-14
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0075"
down_revision: str | None = "0074"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Server-owned: never in sync rows, never copied by snapshots or clones.
    op.add_column(
        "places",
        sa.Column("opening_hours_checked_at", sa.DateTime(timezone=True), nullable=True),
    )
    # The fill job scans places that still have no hours, least recently checked first.
    op.create_index(
        "ix_places_opening_hours_missing",
        "places",
        ["opening_hours_checked_at"],
        postgresql_where=sa.text("opening_hours IS NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_places_opening_hours_missing", table_name="places")
    op.drop_column("places", "opening_hours_checked_at")
