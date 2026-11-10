"""inbound_emails.content_hash: dedupe on (user, Message-ID, raw-mail hash)

The Message-ID is sender-controlled, so on its own it let anyone with the inbox token suppress a
real mail by pre-sending one with the same ID. Existing rows keep content_hash NULL (the raw mail
is sealed, so no backfill); NULLs are distinct in the unique constraint.

Revision ID: 0021
Revises: 0020
Create Date: 2026-11-10
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0021"
down_revision: str | None = "0020"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_NAME = "uq_inbound_emails_user_message_id"


def upgrade() -> None:
    op.add_column("inbound_emails", sa.Column("content_hash", sa.Text(), nullable=True))
    op.drop_constraint(_NAME, "inbound_emails", type_="unique")
    op.create_unique_constraint(_NAME, "inbound_emails", ["user_id", "message_id", "content_hash"])


def downgrade() -> None:
    # Rows sharing a Message-ID (different content) would break the narrower key: keep the oldest
    # as is and make the others' IDs unique (the column is unbounded text), losing no row.
    op.execute(
        "UPDATE inbound_emails a SET message_id = a.message_id || '#' || a.id::text "
        "FROM inbound_emails b WHERE a.user_id = b.user_id AND a.message_id = b.message_id "
        "AND (a.created_at, a.id) > (b.created_at, b.id)"
    )
    op.drop_constraint(_NAME, "inbound_emails", type_="unique")
    op.drop_column("inbound_emails", "content_hash")
    op.create_unique_constraint(_NAME, "inbound_emails", ["user_id", "message_id"])
