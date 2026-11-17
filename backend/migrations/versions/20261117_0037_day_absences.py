"""day_absences (members who skip a day; no row = takes part)

Revision ID: 0037
Revises: 0036
Create Date: 2026-11-17
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0037"
down_revision: str | None = "0036"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "day_absences",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("day_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_day_absences"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_day_absences_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["day_id"], ["days.id"], name="fk_day_absences_day_id_days", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name="fk_day_absences_user_id_users", ondelete="CASCADE"
        ),
    )
    op.create_index("ix_day_absences_trip_id", "day_absences", ["trip_id"])
    op.create_index(
        "uq_day_absences_day_id_user_id",
        "day_absences",
        ["day_id", "user_id"],
        unique=True,
        postgresql_where=sa.text("deleted_at IS NULL"),
    )


def downgrade() -> None:
    op.drop_index("uq_day_absences_day_id_user_id", table_name="day_absences")
    op.drop_index("ix_day_absences_trip_id", table_name="day_absences")
    op.drop_table("day_absences")
