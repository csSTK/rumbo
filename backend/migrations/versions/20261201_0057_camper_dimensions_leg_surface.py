"""trips camper dimensions and route_legs surface/ferry data

Adds nullable vehicle height, width, length and weight to trips (range CHECKs; NULL means unknown)
and nullable unpaved metres and a ferry flag to route_legs. Existing rows stay NULL: no backfill and
no server default, so an unknown value is never read as 0 or false.

Revision ID: 0057
Revises: 0056
Create Date: 2026-12-01
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0057"
down_revision: str | None = "0056"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("trips", sa.Column("vehicle_height_m", sa.Numeric(4, 2), nullable=True))
    op.add_column("trips", sa.Column("vehicle_width_m", sa.Numeric(4, 2), nullable=True))
    op.add_column("trips", sa.Column("vehicle_length_m", sa.Numeric(4, 2), nullable=True))
    op.add_column("trips", sa.Column("vehicle_weight_t", sa.Numeric(4, 1), nullable=True))
    op.create_check_constraint(
        "ck_trips_vehicle_height_m",
        "trips",
        "vehicle_height_m IS NULL OR vehicle_height_m BETWEEN 1.5 AND 4.5",
    )
    op.create_check_constraint(
        "ck_trips_vehicle_width_m",
        "trips",
        "vehicle_width_m IS NULL OR vehicle_width_m BETWEEN 1.5 AND 3.0",
    )
    op.create_check_constraint(
        "ck_trips_vehicle_length_m",
        "trips",
        "vehicle_length_m IS NULL OR vehicle_length_m BETWEEN 2.5 AND 20.0",
    )
    op.create_check_constraint(
        "ck_trips_vehicle_weight_t",
        "trips",
        "vehicle_weight_t IS NULL OR vehicle_weight_t BETWEEN 0.5 AND 40.0",
    )

    op.add_column("route_legs", sa.Column("unpaved_m", sa.Integer(), nullable=True))
    op.add_column("route_legs", sa.Column("has_ferry", sa.Boolean(), nullable=True))
    op.create_check_constraint(
        "ck_route_legs_unpaved_m", "route_legs", "unpaved_m IS NULL OR unpaved_m >= 0"
    )


def downgrade() -> None:
    op.drop_constraint("ck_route_legs_unpaved_m", "route_legs", type_="check")
    op.drop_column("route_legs", "has_ferry")
    op.drop_column("route_legs", "unpaved_m")

    op.drop_constraint("ck_trips_vehicle_weight_t", "trips", type_="check")
    op.drop_constraint("ck_trips_vehicle_length_m", "trips", type_="check")
    op.drop_constraint("ck_trips_vehicle_width_m", "trips", type_="check")
    op.drop_constraint("ck_trips_vehicle_height_m", "trips", type_="check")
    op.drop_column("trips", "vehicle_weight_t")
    op.drop_column("trips", "vehicle_length_m")
    op.drop_column("trips", "vehicle_width_m")
    op.drop_column("trips", "vehicle_height_m")
