"""Web push subscriptions are bound to the login session that created them

Revision ID: 0081
Revises: 0080
Create Date: 2026-12-20
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0081"
down_revision: str | None = "0080"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_FK = "fk_push_subscriptions_session_id_sessions"


def upgrade() -> None:
    # Existing rows cannot be bound to a session, so they cannot be kept: those browsers
    # subscribe again the next time the switch is turned on.
    op.execute("DELETE FROM push_subscriptions")
    op.add_column("push_subscriptions", sa.Column("session_id", sa.Uuid(), nullable=False))
    op.create_foreign_key(
        _FK, "push_subscriptions", "sessions", ["session_id"], ["id"], ondelete="CASCADE"
    )
    op.create_index("ix_push_subscriptions_session_id", "push_subscriptions", ["session_id"])


def downgrade() -> None:
    op.drop_index("ix_push_subscriptions_session_id", table_name="push_subscriptions")
    op.drop_constraint(_FK, "push_subscriptions", type_="foreignkey")
    op.drop_column("push_subscriptions", "session_id")
