"""trip_calendar_links: calendar_read_only error code

A provider that answers 403 to writes means the user may not write to the chosen calendar.
That used to be stored as `provider_error` (the sheet offered 'Try again', which cannot help);
`calendar_read_only` lets the sheet say so. The downgrade maps those rows back to
`provider_error`.

Revision ID: 0086
Revises: 0085
Create Date: 2026-12-29
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0086"
down_revision: str | None = "0085"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.drop_constraint("error_code", "trip_calendar_links", type_="check")
    op.create_check_constraint(
        "error_code",
        "trip_calendar_links",
        "error_code IS NULL OR error_code IN "
        "('calendar_gone', 'provider_error', 'calendar_read_only')",
    )


def downgrade() -> None:
    op.drop_constraint("error_code", "trip_calendar_links", type_="check")
    op.execute(
        "UPDATE trip_calendar_links SET error_code = 'provider_error' "
        "WHERE error_code = 'calendar_read_only'"
    )
    op.create_check_constraint(
        "error_code",
        "trip_calendar_links",
        "error_code IS NULL OR error_code IN ('calendar_gone', 'provider_error')",
    )
