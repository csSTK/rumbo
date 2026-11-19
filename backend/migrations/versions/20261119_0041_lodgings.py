"""lodgings table and days.lodging_id

A lodging is where a group sleeps (hotel, hostel, campsite) for one or more days of a trip. Days
point at their lodging through `days.lodging_id`; the column starts NULL on every existing day.

Revision ID: 0041
Revises: 0040
Create Date: 2026-11-19
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0041"
down_revision: str | None = "0040"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "lodgings",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("place_id", sa.Uuid(), nullable=False),
        sa.Column("booking_id", sa.Uuid(), nullable=True),
        sa.Column("notes", sa.Text(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_lodgings"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_lodgings_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(["place_id"], ["places.id"], name="fk_lodgings_place_id_places"),
        sa.ForeignKeyConstraint(
            ["booking_id"],
            ["bookings.id"],
            name="fk_lodgings_booking_id_bookings",
            ondelete="SET NULL",
        ),
    )
    op.create_index("ix_lodgings_trip_id", "lodgings", ["trip_id"])
    op.create_index("ix_lodgings_place_id", "lodgings", ["place_id"])
    op.create_index("ix_lodgings_booking_id", "lodgings", ["booking_id"])

    op.add_column("days", sa.Column("lodging_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "fk_days_lodging_id_lodgings",
        "days",
        "lodgings",
        ["lodging_id"],
        ["id"],
        ondelete="SET NULL",
    )
    op.create_index("ix_days_lodging_id", "days", ["lodging_id"])


def downgrade() -> None:
    op.drop_index("ix_days_lodging_id", table_name="days")
    op.drop_constraint("fk_days_lodging_id_lodgings", "days", type_="foreignkey")
    op.drop_column("days", "lodging_id")
    op.drop_index("ix_lodgings_booking_id", table_name="lodgings")
    op.drop_index("ix_lodgings_place_id", table_name="lodgings")
    op.drop_index("ix_lodgings_trip_id", table_name="lodgings")
    op.drop_table("lodgings")
