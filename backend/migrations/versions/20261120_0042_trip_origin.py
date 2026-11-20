"""trips.origin_place_id and origin route legs

The trip origin is the place the journey starts from (home, the departure airport). Legs between
the origin and the first/last stop have one stop id NULL and `origin_end` set ('start' or 'end').
The downgrade deletes those origin legs (derived data, recomputed on demand) before restoring
NOT NULL.

Revision ID: 0042
Revises: 0041
Create Date: 2026-11-20
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0042"
down_revision: str | None = "0041"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_CHECK = (
    "(origin_end IS NULL AND from_stop_id IS NOT NULL AND to_stop_id IS NOT NULL)"
    " OR (origin_end IS NOT NULL AND origin_end = 'start'"
    " AND from_stop_id IS NULL AND to_stop_id IS NOT NULL)"
    " OR (origin_end IS NOT NULL AND origin_end = 'end'"
    " AND to_stop_id IS NULL AND from_stop_id IS NOT NULL)"
)


def upgrade() -> None:
    op.add_column("trips", sa.Column("origin_place_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "fk_trips_origin_place_id_places",
        "trips",
        "places",
        ["origin_place_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index("ix_trips_origin_place_id", "trips", ["origin_place_id"])

    op.add_column("route_legs", sa.Column("origin_end", sa.Text(), nullable=True))
    op.alter_column("route_legs", "from_stop_id", nullable=True)
    op.alter_column("route_legs", "to_stop_id", nullable=True)
    op.create_check_constraint("origin_end", "route_legs", _CHECK)


def downgrade() -> None:
    op.drop_constraint("origin_end", "route_legs", type_="check")
    op.execute("DELETE FROM route_legs WHERE origin_end IS NOT NULL")
    op.alter_column("route_legs", "to_stop_id", nullable=False)
    op.alter_column("route_legs", "from_stop_id", nullable=False)
    op.drop_column("route_legs", "origin_end")

    op.drop_index("ix_trips_origin_place_id", table_name="trips")
    op.drop_constraint("fk_trips_origin_place_id_places", "trips", type_="foreignkey")
    op.drop_column("trips", "origin_place_id")
