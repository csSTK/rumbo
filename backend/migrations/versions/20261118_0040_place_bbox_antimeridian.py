"""places bbox CHECK allows boxes crossing the antimeridian (min_lon > max_lon)

Revision ID: 0040
Revises: 0039
Create Date: 2026-11-18
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0040"
down_revision: str | None = "0039"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

NOT_NULL = (
    "bbox_min_lon IS NOT NULL AND bbox_min_lat IS NOT NULL"
    " AND bbox_max_lon IS NOT NULL AND bbox_max_lat IS NOT NULL"
)
ALL_NULL = (
    "bbox_min_lon IS NULL AND bbox_min_lat IS NULL AND bbox_max_lon IS NULL"
    " AND bbox_max_lat IS NULL"
)


def _replace(condition: str) -> None:
    op.drop_constraint(op.f("ck_places_bbox"), "places", type_="check")
    op.create_check_constraint(
        op.f("ck_places_bbox"), "places", f"({ALL_NULL}) OR ({NOT_NULL} AND {condition})"
    )


def upgrade() -> None:
    _replace(
        "bbox_min_lon >= -180 AND bbox_min_lon <= 180"
        " AND bbox_max_lon >= -180 AND bbox_max_lon <= 180 AND bbox_min_lon <> bbox_max_lon"
        " AND (bbox_min_lon < bbox_max_lon OR bbox_max_lon + 360 - bbox_min_lon <= 180)"
        " AND bbox_min_lat >= -90 AND bbox_max_lat <= 90 AND bbox_min_lat < bbox_max_lat"
    )


def downgrade() -> None:
    # Crossing boxes cannot satisfy the old constraint: drop them (the app falls back to point).
    op.execute(
        "UPDATE places SET bbox_min_lon = NULL, bbox_min_lat = NULL, bbox_max_lon = NULL,"
        " bbox_max_lat = NULL WHERE bbox_min_lon > bbox_max_lon"
    )
    _replace(
        "bbox_min_lon >= -180 AND bbox_max_lon <= 180 AND bbox_min_lon < bbox_max_lon"
        " AND bbox_min_lat >= -90 AND bbox_max_lat <= 90 AND bbox_min_lat < bbox_max_lat"
    )
