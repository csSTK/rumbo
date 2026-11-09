"""route_legs table

Revision ID: 0005
Revises: 0004
Create Date: 2026-11-09
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import ARRAY

revision: str = "0005"
down_revision: str | None = "0004"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


class GeographyLine(sa.types.UserDefinedType):  # type: ignore[type-arg]
    """geography(LineString, 4326), frozen here so the migration doesn't depend on app code."""

    cache_ok = True

    def get_col_spec(self, **kw: object) -> str:
        return "geography(LineString, 4326)"


_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "route_legs",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("from_stop_id", sa.Uuid(), nullable=False),
        sa.Column("to_stop_id", sa.Uuid(), nullable=False),
        sa.Column("mode", sa.String(10), nullable=False),
        sa.Column("distance_m", sa.Integer(), nullable=False),
        sa.Column("duration_s", sa.Integer(), nullable=False),
        sa.Column("geometry", GeographyLine(), nullable=True),
        sa.Column(
            "toll_countries", ARRAY(sa.String(2)), server_default=sa.text("'{}'"), nullable=False
        ),
        sa.Column("computed_at", _TS, nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_route_legs"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_route_legs_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["from_stop_id"],
            ["stops.id"],
            name="fk_route_legs_from_stop_id_stops",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["to_stop_id"], ["stops.id"], name="fk_route_legs_to_stop_id_stops", ondelete="CASCADE"
        ),
        sa.CheckConstraint(
            "mode IN ('drive', 'walk', 'transit', 'ferry', 'flight')", name="ck_route_legs_mode"
        ),
        sa.CheckConstraint("distance_m >= 0", name="ck_route_legs_distance_m"),
        sa.CheckConstraint("duration_s >= 0", name="ck_route_legs_duration_s"),
    )
    op.create_index("ix_route_legs_trip_id", "route_legs", ["trip_id"])
    op.create_index("ix_route_legs_to_stop_id", "route_legs", ["to_stop_id"])
    op.create_index(
        "uq_route_legs_from_stop_id_to_stop_id",
        "route_legs",
        ["from_stop_id", "to_stop_id"],
        unique=True,
        postgresql_where=sa.text("deleted_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_table("route_legs")
