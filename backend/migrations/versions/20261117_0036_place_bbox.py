"""places.bbox_* (optional geocoder bounding box)

Revision ID: 0036
Revises: 0035
Create Date: 2026-11-17
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0036"
down_revision: str | None = "0035"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

COLUMNS = ("bbox_min_lon", "bbox_min_lat", "bbox_max_lon", "bbox_max_lat")


def upgrade() -> None:
    for name in COLUMNS:
        op.add_column("places", sa.Column(name, sa.Float(), nullable=True))
    op.create_check_constraint(
        op.f("ck_places_bbox"),
        "places",
        "(bbox_min_lon IS NULL AND bbox_min_lat IS NULL AND bbox_max_lon IS NULL"
        " AND bbox_max_lat IS NULL)"
        " OR (bbox_min_lon IS NOT NULL AND bbox_min_lat IS NOT NULL"
        " AND bbox_max_lon IS NOT NULL AND bbox_max_lat IS NOT NULL"
        " AND bbox_min_lon >= -180 AND bbox_max_lon <= 180 AND bbox_min_lon < bbox_max_lon"
        " AND bbox_min_lat >= -90 AND bbox_max_lat <= 90 AND bbox_min_lat < bbox_max_lat)",
    )


def downgrade() -> None:
    op.drop_constraint(op.f("ck_places_bbox"), "places", type_="check")
    for name in reversed(COLUMNS):
        op.drop_column("places", name)
