"""notification_push_mutes (push kind groups a user turned off)

Revision ID: 0034
Revises: 0033
Create Date: 2026-11-17
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0034"
down_revision: str | None = "0033"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)
GROUPS = (
    "train_status",
    "booking_import",
    "settle_up",
    "document_expiry",
    "poll_closed",
    "trip_invite",
)


def upgrade() -> None:
    op.create_table(
        "notification_push_mutes",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("kind_group", sa.Text(), nullable=False),
        sa.CheckConstraint(
            f"kind_group IN ({', '.join(repr(g) for g in GROUPS)})",
            name=op.f("ck_notification_push_mutes_kind_group"),
        ),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_notification_push_mutes_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_notification_push_mutes")),
        sa.UniqueConstraint("user_id", "kind_group", name="uq_notification_push_mutes_user_group"),
    )


def downgrade() -> None:
    op.drop_table("notification_push_mutes")
