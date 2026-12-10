"""ai web search: user_ai_settings.web_search_enabled and ai_usage.web_searches

Revision ID: 0065
Revises: 0064
Create Date: 2026-12-06
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0065"
down_revision: str | None = "0064"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "user_ai_settings",
        sa.Column("web_search_enabled", sa.Boolean(), server_default=sa.false(), nullable=False),
    )
    op.add_column(
        "ai_usage",
        sa.Column("web_searches", sa.Integer(), server_default="0", nullable=False),
    )


def downgrade() -> None:
    op.drop_column("ai_usage", "web_searches")
    op.drop_column("user_ai_settings", "web_search_enabled")
