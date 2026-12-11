"""users.home_country: optional ISO 3166-1 alpha-2 home country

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
    op.add_column("users", sa.Column("home_country", sa.CHAR(length=2), nullable=True))
    op.create_check_constraint(
        "home_country", "users", sa.column("home_country").op("~")("^[A-Z]{2}$")
    )


def downgrade() -> None:
    op.drop_constraint("home_country", "users", type_="check")
    op.drop_column("users", "home_country")
