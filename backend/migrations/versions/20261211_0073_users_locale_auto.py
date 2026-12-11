"""users.locale_auto: follow the device language (existing users keep their explicit choice)

Revision ID: 0073
Revises: 0072
Create Date: 2026-12-11
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0073"
down_revision: str | None = "0072"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    # Existing rows get false (their stored locale stays); new rows default to true.
    op.add_column(
        "users",
        sa.Column("locale_auto", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.alter_column("users", "locale_auto", server_default=sa.true())


def downgrade() -> None:
    op.drop_column("users", "locale_auto")
