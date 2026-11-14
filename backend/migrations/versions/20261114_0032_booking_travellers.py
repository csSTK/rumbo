"""booking_travellers (who a booking is for; none = everyone)

Revision ID: 0032
Revises: 0031
Create Date: 2026-11-14
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0032"
down_revision: str | None = "0031"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Target of the traveller rows' (booking_id, trip_id) FK, so a row can't name another trip.
    op.create_unique_constraint("uq_bookings_id_trip_id", "bookings", ["id", "trip_id"])
    op.create_table(
        "booking_travellers",
        sa.Column("booking_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.PrimaryKeyConstraint("booking_id", "user_id", name="pk_booking_travellers"),
        sa.ForeignKeyConstraint(
            ["booking_id", "trip_id"],
            ["bookings.id", "bookings.trip_id"],
            name="fk_booking_travellers_booking_id_bookings",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["trip_id", "user_id"],
            ["trip_members.trip_id", "trip_members.user_id"],
            name="fk_booking_travellers_trip_id_user_id_trip_members",
            deferrable=True,
            initially="IMMEDIATE",
        ),
    )
    op.create_index("ix_booking_travellers_user_id", "booking_travellers", ["user_id"])


def downgrade() -> None:
    op.drop_index("ix_booking_travellers_user_id", table_name="booking_travellers")
    op.drop_table("booking_travellers")
    op.drop_constraint("uq_bookings_id_trip_id", "bookings", type_="unique")
