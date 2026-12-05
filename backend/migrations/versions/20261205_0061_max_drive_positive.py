"""trips.max_drive_minutes_per_day must be positive or NULL

The API schemas have required a positive value since rumbo-zmi.33, but the CHECK still allowed 0.
Existing zeros become NULL (no limit) and the CHECK becomes `> 0`. Downgrade restores the
`>= 0` CHECK; the NULLs stay.

Revision ID: 0061
Revises: 0060
Create Date: 2026-12-05
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0061"
down_revision: str | None = "0060"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        "UPDATE trips SET max_drive_minutes_per_day = NULL WHERE max_drive_minutes_per_day = 0"
    )
    op.drop_constraint("max_drive_minutes_per_day", "trips", type_="check")
    op.create_check_constraint(
        "max_drive_minutes_per_day",
        "trips",
        "max_drive_minutes_per_day IS NULL OR max_drive_minutes_per_day > 0",
    )


def downgrade() -> None:
    op.drop_constraint("max_drive_minutes_per_day", "trips", type_="check")
    op.create_check_constraint(
        "max_drive_minutes_per_day",
        "trips",
        "max_drive_minutes_per_day IS NULL OR max_drive_minutes_per_day >= 0",
    )
