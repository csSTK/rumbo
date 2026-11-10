"""inbound_emails table and the bookings.inbound_email_id foreign key

Revision ID: 0016
Revises: 0015
Create Date: 2026-11-10
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision: str = "0016"
down_revision: str | None = "0015"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        "inbound_emails",
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("received_at", _TS, nullable=False),
        sa.Column("subject", sa.Text(), server_default="", nullable=False),
        sa.Column("sender", sa.Text(), server_default="", nullable=False),
        sa.Column("raw_object_key", sa.Text(), nullable=False),
        sa.Column("status", sa.String(20), server_default="pending", nullable=False),
        sa.Column("extracted", JSONB(), nullable=True),
        sa.Column("error", sa.Text(), nullable=True),
        sa.PrimaryKeyConstraint("id", name="pk_inbound_emails"),
        sa.ForeignKeyConstraint(
            ["user_id"], ["users.id"], name="fk_inbound_emails_user_id_users", ondelete="CASCADE"
        ),
        sa.CheckConstraint(
            "status IN ('pending', 'parsed', 'needs_review', 'failed', 'ignored')",
            name="ck_inbound_emails_status",
        ),
    )
    op.create_index("ix_inbound_emails_user_id", "inbound_emails", ["user_id"])

    op.create_index("ix_bookings_inbound_email_id", "bookings", ["inbound_email_id"])
    op.create_foreign_key(
        "fk_bookings_inbound_email_id_inbound_emails",
        "bookings",
        "inbound_emails",
        ["inbound_email_id"],
        ["id"],
        ondelete="SET NULL",
    )


def downgrade() -> None:
    op.drop_constraint(
        "fk_bookings_inbound_email_id_inbound_emails", "bookings", type_="foreignkey"
    )
    op.drop_index("ix_bookings_inbound_email_id", table_name="bookings")
    op.drop_index("ix_inbound_emails_user_id", table_name="inbound_emails")
    op.drop_table("inbound_emails")
