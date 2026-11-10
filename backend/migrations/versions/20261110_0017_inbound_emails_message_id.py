"""inbound_emails.message_id with a per-user unique constraint (poll dedupe)

Revision ID: 0017
Revises: 0016
Create Date: 2026-11-10
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0017"
down_revision: str | None = "0016"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("inbound_emails", sa.Column("message_id", sa.Text(), nullable=True))
    op.create_unique_constraint(
        "uq_inbound_emails_user_message_id", "inbound_emails", ["user_id", "message_id"]
    )


def downgrade() -> None:
    op.drop_constraint("uq_inbound_emails_user_message_id", "inbound_emails", type_="unique")
    op.drop_column("inbound_emails", "message_id")
