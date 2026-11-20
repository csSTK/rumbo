"""bookings.timezone

IANA time zone a booking's times are local to, so viewers in any zone see it on the same trip
day. Existing bookings take the zone of their start place, else their stop's place, else their
end place; the rest stay null (clients fall back to the viewer's zone).

Revision ID: 0044
Revises: 0043
Create Date: 2026-11-20
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0044"
down_revision: str | None = "0043"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("bookings", sa.Column("timezone", sa.String(length=64), nullable=True))
    op.execute(
        """
        UPDATE bookings b SET timezone = p.timezone
        FROM places p
        WHERE p.id = COALESCE(
            b.start_place_id,
            (SELECT s.place_id FROM stops s WHERE s.id = b.stop_id),
            b.end_place_id
        )
        """
    )


def downgrade() -> None:
    op.drop_column("bookings", "timezone")
