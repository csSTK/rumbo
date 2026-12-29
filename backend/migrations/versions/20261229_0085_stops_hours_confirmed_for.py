"""stops.hours_confirmed_for: the trip date a member confirmed the stop as open for.

Revision ID: 0085
Revises: 0084
"""

import sqlalchemy as sa
from alembic import op

revision = "0085"
down_revision = "0084"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("stops", sa.Column("hours_confirmed_for", sa.Date(), nullable=True))


def downgrade() -> None:
    op.drop_column("stops", "hours_confirmed_for")
