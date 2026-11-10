"""fx_rates and fx_fetches: ECB daily rate cache and its once-a-day fetch throttle

Revision ID: 0015
Revises: 0014
Create Date: 2026-11-09
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0015"
down_revision: str | None = "0014"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.create_table(
        "fx_rates",
        sa.Column("rate_date", sa.Date(), nullable=False),
        sa.Column("currency", sa.String(3), nullable=False),
        sa.Column("rate", sa.Numeric(18, 8), nullable=False),
        sa.CheckConstraint("currency ~ '^[A-Z]{3}$'", name="ck_fx_rates_currency"),
        sa.CheckConstraint("rate > 0", name="ck_fx_rates_rate"),
        sa.PrimaryKeyConstraint("rate_date", "currency", name="pk_fx_rates"),
    )
    op.create_table(
        "fx_fetches",
        sa.Column("fetch_date", sa.Date(), nullable=False),
        sa.Column("kind", sa.String(10), nullable=False),
        sa.PrimaryKeyConstraint("fetch_date", "kind", name="pk_fx_fetches"),
    )


def downgrade() -> None:
    op.drop_table("fx_fetches")
    op.drop_table("fx_rates")
