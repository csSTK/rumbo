"""Native push: native_push_subscriptions (FCM / APNs tokens bound to a login session)

Revision ID: 0080
Revises: 0079
Create Date: 2026-12-18
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0080"
down_revision: str | None = "0079"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "native_push_subscriptions",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("session_id", sa.Uuid(), nullable=False),
        sa.Column("platform", sa.Text(), nullable=False),
        sa.Column("token", sa.Text(), nullable=False),
        sa.Column("last_success_at", _TS, nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_native_push_subscriptions"),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name="fk_native_push_subscriptions_user_id_users",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["session_id"],
            ["sessions.id"],
            name="fk_native_push_subscriptions_session_id_sessions",
            ondelete="CASCADE",
        ),
        sa.UniqueConstraint("token", name="uq_native_push_subscriptions_token"),
        sa.CheckConstraint("platform IN ('android', 'ios')", name="platform"),
    )
    op.create_index(
        "ix_native_push_subscriptions_user_id", "native_push_subscriptions", ["user_id"]
    )


def downgrade() -> None:
    op.drop_index("ix_native_push_subscriptions_user_id", table_name="native_push_subscriptions")
    op.drop_table("native_push_subscriptions")
