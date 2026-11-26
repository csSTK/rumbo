"""trip_share_links.include_origin: owner opt-in to show the trip origin on the share page

Existing links stay without the origin (false).

Revision ID: 0050
Revises: 0049
Create Date: 2026-11-25
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0050"
down_revision: str | None = "0049"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "trip_share_links",
        sa.Column("include_origin", sa.Boolean(), server_default=sa.false(), nullable=False),
    )


def downgrade() -> None:
    op.drop_column("trip_share_links", "include_origin")
