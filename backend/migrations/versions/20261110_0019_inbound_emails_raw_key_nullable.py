"""inbound_emails.raw_object_key nullable (cleared when the raw mail is purged)

Revision ID: 0019
Revises: 0018
Create Date: 2026-11-10
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0019"
down_revision: str | None = "0018"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.alter_column("inbound_emails", "raw_object_key", existing_type=sa.Text(), nullable=True)


def downgrade() -> None:
    # Purged rows have no key to restore; a placeholder keeps the NOT NULL constraint valid.
    op.execute("UPDATE inbound_emails SET raw_object_key = '' WHERE raw_object_key IS NULL")
    op.alter_column("inbound_emails", "raw_object_key", existing_type=sa.Text(), nullable=False)
