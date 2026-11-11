"""trip_share_links: at most one active link per trip (partial unique index)

Before this, only the service's trip row lock kept a trip to one active link. Existing data is
repaired first: for each trip with more than one active link, all but the newest (created_at,
then id) are revoked (revoked_at and updated_at set to now()), so the index can be created.
Revoked links are never touched.

Revision ID: 0024
Revises: 0023
Create Date: 2026-11-11
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0024"
down_revision: str | None = "0023"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.execute(
        "UPDATE trip_share_links s SET revoked_at = now(), updated_at = now() FROM ("
        "SELECT id, row_number() OVER ("
        "PARTITION BY trip_id ORDER BY created_at DESC, id DESC) AS rn "
        "FROM trip_share_links WHERE revoked_at IS NULL) r "
        "WHERE s.id = r.id AND r.rn > 1"
    )
    op.create_index(
        "uq_trip_share_links_one_active",
        "trip_share_links",
        ["trip_id"],
        unique=True,
        postgresql_where=sa.text("revoked_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index("uq_trip_share_links_one_active", table_name="trip_share_links")
