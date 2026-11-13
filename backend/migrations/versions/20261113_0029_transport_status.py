"""transport_status table (one live status row per booking; not in the sync registry yet)

Revision ID: 0029
Revises: 0028
Create Date: 2026-11-13
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0029"
down_revision: str | None = "0028"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)
_STATUSES = (
    "scheduled",
    "on_time",
    "delayed",
    "cancelled",
    "departed",
    "arrived",
    "diverted",
    "unknown",
)
_PROVIDERS = ("db", "sbb")


def upgrade() -> None:
    op.create_table(
        "transport_status",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
        sa.Column("booking_id", sa.Uuid(), nullable=False),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("carrier_code", sa.Text(), nullable=True),
        sa.Column("service_number", sa.Text(), nullable=True),
        sa.Column("service_date", sa.Date(), nullable=False),
        sa.Column("status", sa.String(length=20), nullable=False),
        sa.Column("scheduled_departure", _TS, nullable=True),
        sa.Column("scheduled_arrival", _TS, nullable=True),
        sa.Column("expected_departure", _TS, nullable=True),
        sa.Column("expected_arrival", _TS, nullable=True),
        sa.Column("departure_platform", sa.Text(), nullable=True),
        sa.Column("arrival_platform", sa.Text(), nullable=True),
        sa.Column("delay_minutes", sa.Integer(), nullable=True),
        sa.Column("provider", sa.String(length=10), nullable=False),
        sa.Column("fetched_at", _TS, nullable=False),
        sa.Column("notified_status", sa.String(length=20), nullable=True),
        sa.Column("notified_delay_minutes", sa.Integer(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_transport_status"),
        sa.ForeignKeyConstraint(
            ["booking_id"],
            ["bookings.id"],
            name="fk_transport_status_booking_id_bookings",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_transport_status_trip_id_trips", ondelete="CASCADE"
        ),
        sa.UniqueConstraint("booking_id", name="uq_transport_status_booking_id"),
        sa.CheckConstraint(
            "status IN (" + ", ".join(repr(s) for s in _STATUSES) + ")",
            name="status",  # naming convention adds ck_transport_status_
        ),
        sa.CheckConstraint(
            "provider IN (" + ", ".join(repr(p) for p in _PROVIDERS) + ")",
            name="provider",  # naming convention adds ck_transport_status_
        ),
    )
    op.create_index("ix_transport_status_trip_id", "transport_status", ["trip_id"])


def downgrade() -> None:
    op.drop_index("ix_transport_status_trip_id", table_name="transport_status")
    op.drop_table("transport_status")
