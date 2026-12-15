"""on-trip reminders: reminder kinds, the reminders push group and the reminder ledger

Revision ID: 0070
Revises: 0069
Create Date: 2026-12-09
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision: str = "0070"
down_revision: str | None = "0069"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_OLD_KINDS = (
    "transport_delay",
    "transport_cancelled",
    "platform_change",
    "connection_at_risk",
    "booking_imported",
    "settle_up",
    "document_expiring",
    "poll_closed",
    "trip_invite",
    "poll_started",
)
_REMINDER_KINDS = ("check_in", "time_to_leave", "lodging_check_out")
_OLD_GROUPS = (
    "train_status",
    "booking_import",
    "settle_up",
    "document_expiry",
    "poll_closed",
    "trip_invite",
)


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


def _set_checks(kinds: tuple[str, ...], groups: tuple[str, ...]) -> None:
    op.drop_constraint("kind", "notifications", type_="check")
    op.create_check_constraint("kind", "notifications", _in("kind", kinds))
    op.drop_constraint("kind_group", "notification_push_mutes", type_="check")
    op.create_check_constraint("kind_group", "notification_push_mutes", _in("kind_group", groups))


def upgrade() -> None:
    _set_checks((*_OLD_KINDS, *_REMINDER_KINDS), (*_OLD_GROUPS, "reminders"))
    op.create_table(
        "reminder_ledger",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("kind", sa.Text(), nullable=False),
        sa.Column("subject_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("due_at", postgresql.TIMESTAMP(timezone=True), nullable=False),
        sa.Column(
            "created_at",
            postgresql.TIMESTAMP(timezone=True),
            server_default=sa.func.now(),
            nullable=False,
        ),
        sa.CheckConstraint(_in("kind", _REMINDER_KINDS), name=op.f("ck_reminder_ledger_kind")),
        sa.ForeignKeyConstraint(
            ["user_id"],
            ["users.id"],
            name=op.f("fk_reminder_ledger_user_id_users"),
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["trip_id"],
            ["trips.id"],
            name=op.f("fk_reminder_ledger_trip_id_trips"),
            ondelete="CASCADE",
        ),
        sa.PrimaryKeyConstraint("id", name=op.f("pk_reminder_ledger")),
        sa.UniqueConstraint(
            "kind", "subject_id", "user_id", "due_at", name="uq_reminder_ledger_reminder"
        ),
    )
    op.create_index("ix_reminder_ledger_user_id", "reminder_ledger", ["user_id"])
    op.create_index("ix_reminder_ledger_trip_id", "reminder_ledger", ["trip_id"])


def downgrade() -> None:
    op.drop_table("reminder_ledger")
    op.execute(f"DELETE FROM notifications WHERE {_in('kind', _REMINDER_KINDS)}")  # noqa: S608
    op.execute("DELETE FROM notification_push_mutes WHERE kind_group = 'reminders'")
    _set_checks(_OLD_KINDS, _OLD_GROUPS)
