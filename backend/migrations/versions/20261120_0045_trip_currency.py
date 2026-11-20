"""trips.currency

The currency a trip's expenses, shares, balances and settlements are held in. Existing trips take
what the budget code used to derive: the daily budget currency, else the owner's home currency,
else EUR.

Revision ID: 0045
Revises: 0044
Create Date: 2026-11-20
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0045"
down_revision: str | None = "0044"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("trips", sa.Column("currency", sa.String(length=3), nullable=True))
    op.execute(
        """
        UPDATE trips t SET currency = COALESCE(
            t.daily_budget_currency,
            (
                SELECT u.home_currency FROM users u
                JOIN trip_members m ON m.user_id = u.id
                WHERE m.trip_id = t.id AND m.role = 'owner'
                ORDER BY u.id LIMIT 1
            ),
            'EUR'
        )
        """
    )
    op.alter_column("trips", "currency", nullable=False, server_default="EUR")


def downgrade() -> None:
    op.drop_column("trips", "currency")
