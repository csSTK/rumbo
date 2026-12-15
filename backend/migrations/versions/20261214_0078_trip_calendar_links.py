"""Calendar sync: trip_calendar_links (one calendar link per member and trip)

Revision ID: 0078
Revises: 0077
Create Date: 2026-12-14
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0078"
down_revision: str | None = "0077"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "trip_calendar_links",
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("account_id", sa.Uuid(), nullable=False),
        sa.Column("calendar_id", sa.Text(), nullable=False),
        sa.Column("calendar_name", sa.Text(), nullable=True),
        sa.Column("status", sa.String(length=24), server_default="active", nullable=False),
        sa.Column("sync_token", sa.Text(), nullable=True),
        sa.Column("last_pushed_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("last_pulled_at", sa.DateTime(timezone=True), nullable=True),
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column(
            "created_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.Column(
            "updated_at", sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False
        ),
        sa.CheckConstraint(
            "status IN ('active', 'removing')", name=op.f("ck_trip_calendar_links_status")
        ),
        sa.ForeignKeyConstraint(
            ["trip_id"],
            ["trips.id"],
            name="fk_trip_calendar_links_trip_id_trips",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name="fk_trip_calendar_links_user_id_users",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["account_id"],
            ["calendar_accounts.id"],
            name="fk_trip_calendar_links_account_id_calendar_accounts",
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_trip_calendar_links")),
        sa.UniqueConstraint("trip_id", "user_id", name="uq_trip_calendar_links_trip_id_user_id"),
    )
    op.create_index(op.f("ix_trip_calendar_links_user_id"), "trip_calendar_links", ["user_id"])
    op.create_index(
        op.f("ix_trip_calendar_links_account_id"), "trip_calendar_links", ["account_id"]
    )


def downgrade() -> None:
    op.drop_index(op.f("ix_trip_calendar_links_account_id"), table_name="trip_calendar_links")
    op.drop_index(op.f("ix_trip_calendar_links_user_id"), table_name="trip_calendar_links")
    op.drop_table("trip_calendar_links")
