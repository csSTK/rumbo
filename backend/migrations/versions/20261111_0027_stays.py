"""stays table and days.stay_id; city trips with a destination get one stay over their days

Backfill: every live city_trip with a destination_place_id gets one stay (position 0, nights = its
live day count, at least 1) and its live days point at it. Other trips are untouched.

Revision ID: 0027
Revises: 0026
Create Date: 2026-11-11
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0027"
down_revision: str | None = "0026"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "stays",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("place_id", sa.Uuid(), nullable=False),
        sa.Column("position", sa.Integer(), nullable=False),
        sa.Column("nights", sa.Integer(), nullable=False),
        sa.Column("notes", sa.Text(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_stays"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_stays_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["place_id"], ["places.id"], name="fk_stays_place_id_places"),
        sa.CheckConstraint("position >= 0", name="ck_stays_position"),
        sa.CheckConstraint("nights >= 1", name="ck_stays_nights"),
    )
    op.create_index("ix_stays_trip_id", "stays", ["trip_id"])
    op.create_index("ix_stays_place_id", "stays", ["place_id"])
    op.create_index(
        "uq_stays_trip_id_position",
        "stays",
        ["trip_id", "position"],
        unique=True,
        postgresql_where=sa.text("deleted_at IS NULL"),
    )

    op.add_column("days", sa.Column("stay_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "fk_days_stay_id_stays", "days", "stays", ["stay_id"], ["id"], ondelete="SET NULL"
    )
    op.create_index("ix_days_stay_id", "days", ["stay_id"])

    # Backfill: one stay per live city trip with a destination, then its live days point at it.
    op.execute(
        "INSERT INTO stays (id, trip_id, place_id, position, nights) "
        "SELECT gen_random_uuid(), t.id, t.destination_place_id, 0, GREATEST(1, ("
        "SELECT count(*) FROM days d WHERE d.trip_id = t.id AND d.deleted_at IS NULL)) "
        "FROM trips t WHERE t.travel_style = 'city_trip' "
        "AND t.destination_place_id IS NOT NULL AND t.deleted_at IS NULL"
    )
    op.execute(
        "UPDATE days d SET stay_id = s.id FROM stays s "
        "WHERE s.trip_id = d.trip_id AND s.position = 0 AND d.deleted_at IS NULL"
    )


def downgrade() -> None:
    op.drop_index("ix_days_stay_id", table_name="days")
    op.drop_constraint("fk_days_stay_id_stays", "days", type_="foreignkey")
    op.drop_column("days", "stay_id")
    op.drop_index("uq_stays_trip_id_position", table_name="stays")
    op.drop_index("ix_stays_place_id", table_name="stays")
    op.drop_index("ix_stays_trip_id", table_name="stays")
    op.drop_table("stays")
