"""trip_share_links.include_wishlist: owner opt-in to copy the trip wishlist with share-link copies

Existing links stay without the wishlist (false).

Revision ID: 0052
Revises: 0051
Create Date: 2026-11-28
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0052"
down_revision: str | None = "0051"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "trip_share_links",
        sa.Column("include_wishlist", sa.Boolean(), server_default=sa.false(), nullable=False),
    )


def downgrade() -> None:
    op.drop_column("trip_share_links", "include_wishlist")
