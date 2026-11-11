"""trips.destination_place_id: the trip's destination place (nullable; cleared when the place goes)

Revision ID: 0026
Revises: 0025
Create Date: 2026-11-11
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0026"
down_revision: str | None = "0025"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("trips", sa.Column("destination_place_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "fk_trips_destination_place_id_places",
        "trips",
        "places",
        ["destination_place_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index("ix_trips_destination_place_id", "trips", ["destination_place_id"])


def downgrade() -> None:
    op.drop_index("ix_trips_destination_place_id", table_name="trips")
    op.drop_constraint("fk_trips_destination_place_id_places", "trips", type_="foreignkey")
    op.drop_column("trips", "destination_place_id")
