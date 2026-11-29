"""checklist_items.ever_shared: whether an item was ever visible to the other members

A private item that was never shared must not send other members a tombstone when its owner edits
it (the tombstone would reveal that it exists and when it is touched). `ever_shared` is true from
the moment an item is created shared or switched to shared and never goes back to false. Backfill:
true for the items that are shared now; items already private stay false (the table does not record
whether they were shared before, so a later switch to private still tombstones only if they were
shared since this migration).

Revision ID: 0054
Revises: 0053
Create Date: 2026-11-29
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0054"
down_revision: str | None = "0053"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "checklist_items",
        sa.Column("ever_shared", sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.execute("UPDATE checklist_items SET ever_shared = true WHERE private_user_id IS NULL")


def downgrade() -> None:
    op.drop_column("checklist_items", "ever_shared")
