"""bookings.attachment_version

Bumped when a booking's attachment is set, replaced or removed, so offline clients refetch a
ticket only when its bytes changed. Existing attached bookings start at 1.

Revision ID: 0043
Revises: 0042
Create Date: 2026-11-20
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0043"
down_revision: str | None = "0042"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "bookings",
        sa.Column("attachment_version", sa.Integer(), server_default="0", nullable=False),
    )
    op.execute("UPDATE bookings SET attachment_version = 1 WHERE attachment_key IS NOT NULL")


def downgrade() -> None:
    op.drop_column("bookings", "attachment_version")
