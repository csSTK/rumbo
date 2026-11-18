"""chat_sessions turn lease: turn_started_at and turn_token for the chat turn in flight

Revision ID: 0039
Revises: 0038
Create Date: 2026-11-18
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0039"
down_revision: str | None = "0038"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "chat_sessions", sa.Column("turn_started_at", sa.DateTime(timezone=True), nullable=True)
    )
    op.add_column("chat_sessions", sa.Column("turn_token", sa.Uuid(), nullable=True))


def downgrade() -> None:
    op.drop_column("chat_sessions", "turn_token")
    op.drop_column("chat_sessions", "turn_started_at")
