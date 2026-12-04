"""public holiday cache: holiday_fetches and public_holidays (not trip data)

Revision ID: 0058
Revises: 0057
Create Date: 2026-12-04
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0058"
down_revision: str | None = "0057"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "holiday_fetches",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("country", sa.CHAR(length=2), nullable=False),
        sa.Column("year", sa.Integer(), nullable=False),
        sa.Column("fetched_at", sa.DateTime(timezone=True), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_holiday_fetches"),
        sa.UniqueConstraint("country", "year", name="uq_holiday_fetches_country_year"),
    )
    op.create_table(
        "public_holidays",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("country", sa.CHAR(length=2), nullable=False),
        sa.Column("year", sa.Integer(), nullable=False),
        sa.Column("date", sa.Date(), nullable=False),
        sa.Column("local_name", sa.String(length=120), nullable=False),
        sa.Column("name", sa.String(length=120), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_public_holidays"),
        sa.UniqueConstraint(
            "country",
            "date",
            "local_name",
            name="uq_public_holidays_country_date_local_name",
        ),
    )
    op.create_index("ix_public_holidays_country_date", "public_holidays", ["country", "date"])


def downgrade() -> None:
    op.drop_index("ix_public_holidays_country_date", table_name="public_holidays")
    op.drop_table("public_holidays")
    op.drop_table("holiday_fetches")
