"""low_emission_zones: zone polygons, the fetched-cell ledger and the legs' zone snapshot

`route_legs.low_emission_zones` is NULL = not checked yet, [] = checked and none; existing legs
stay NULL (no backfill, the on-demand retry fills them).

Revision ID: 0068
Revises: 0067
Create Date: 2026-12-07
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0068"
down_revision: str | None = "0067"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


class Geography(sa.types.UserDefinedType):  # type: ignore[type-arg]
    """geography(MultiPolygon, 4326), frozen here so the migration doesn't depend on app code."""

    cache_ok = True

    def get_col_spec(self, **kw: object) -> str:
        return "geography(MultiPolygon, 4326)"


_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "low_emission_zones",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("osm_ref", sa.String(64), nullable=False),
        sa.Column("kind", sa.String(20), nullable=False),
        sa.Column("name", sa.String(200), nullable=True),
        sa.Column("country_code", sa.String(2), nullable=False),
        sa.Column("website", sa.String(500), nullable=True),
        sa.Column("geom", Geography(), nullable=False),
        sa.Column("fetched_at", _TS, nullable=False),
        sa.PrimaryKeyConstraint("id"),
        sa.UniqueConstraint("osm_ref", name="uq_low_emission_zones_osm_ref"),
        sa.CheckConstraint("kind IN ('low_emission_zone', 'limited_traffic')", name="kind"),
    )
    op.create_index(
        "ix_low_emission_zones_geom", "low_emission_zones", ["geom"], postgresql_using="gist"
    )
    op.create_table(
        "lez_area_fetches",
        sa.Column("cell", sa.String(16), nullable=False),
        sa.Column("fetched_at", _TS, nullable=False),
        sa.Column("failed", sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.PrimaryKeyConstraint("cell"),
    )
    op.add_column("route_legs", sa.Column("low_emission_zones", postgresql.JSONB(), nullable=True))


def downgrade() -> None:
    op.drop_column("route_legs", "low_emission_zones")
    op.drop_table("lez_area_fetches")
    op.drop_index("ix_low_emission_zones_geom", table_name="low_emission_zones")
    op.drop_table("low_emission_zones")
