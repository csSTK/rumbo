"""bookings table

Revision ID: 0013
Revises: 0012
Create Date: 2026-11-09
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "0013"
down_revision: str | None = "0012"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "bookings",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("stop_id", sa.Uuid(), nullable=True),
        sa.Column("type", sa.String(20), nullable=False),
        sa.Column("provider", sa.String(200), nullable=True),
        sa.Column("confirmation_code", sa.String(100), nullable=True),
        sa.Column("starts_at", _TS, nullable=True),
        sa.Column("ends_at", _TS, nullable=True),
        sa.Column("start_place_id", sa.Uuid(), nullable=True),
        sa.Column("end_place_id", sa.Uuid(), nullable=True),
        sa.Column("price_minor", sa.Integer(), nullable=True),
        sa.Column("currency", sa.String(3), nullable=True),
        sa.Column("details", JSONB(), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column("attachment_key", sa.Text(), nullable=True),
        sa.Column("source", sa.String(10), server_default="manual", nullable=False),
        sa.Column("inbound_email_id", sa.Uuid(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_bookings"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_bookings_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["stop_id"], ["stops.id"], name="fk_bookings_stop_id_stops", ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["start_place_id"], ["places.id"], name="fk_bookings_start_place_id_places"
        ),
        sa.ForeignKeyConstraint(
            ["end_place_id"], ["places.id"], name="fk_bookings_end_place_id_places"
        ),
        sa.CheckConstraint(
            "type IN ('accommodation', 'campsite', 'flight', 'train', 'bus', 'ferry', "
            "'car_rental', 'activity', 'other')",
            name="ck_bookings_type",
        ),
        sa.CheckConstraint("source IN ('manual', 'email')", name="ck_bookings_source"),
        sa.CheckConstraint(
            "(price_minor IS NULL) = (currency IS NULL)",
            name="ck_bookings_price_and_currency_together",
        ),
        sa.CheckConstraint(
            "price_minor IS NULL OR price_minor >= 0", name="ck_bookings_price_minor"
        ),
        sa.CheckConstraint(
            "starts_at IS NULL OR ends_at IS NULL OR ends_at >= starts_at",
            name="ck_bookings_ends_after_starts",
        ),
    )
    op.create_index("ix_bookings_trip_id", "bookings", ["trip_id"])
    op.create_index("ix_bookings_stop_id", "bookings", ["stop_id"])
    op.create_index("ix_bookings_start_place_id", "bookings", ["start_place_id"])
    op.create_index("ix_bookings_end_place_id", "bookings", ["end_place_id"])


def downgrade() -> None:
    op.drop_table("bookings")
