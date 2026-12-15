"""checklist_items.ever_shared backfill for items that provably were shared

Migration 0054 backfilled ever_shared = false for every row that was private at migration time,
including items shared earlier. A blanked never-shared row is hidden from every pull, so removing
the owner left other members' devices without a tombstone. This sets ever_shared = true for rows
that provably were shared: created before private items existed (0047, 2026-11-21) or checked by
another member than the private owner. updated_at and version are bumped so delta pulls deliver
the blank tombstone. Accepted gap: items created private after 2026-11-21, shared, made private
again before 0054 and never checked by another member stay false.

Revision ID: 0069
Revises: 0068
Create Date: 2026-12-08
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0069"
down_revision: str | None = "0068"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

BACKFILL_SQL = (
    "UPDATE checklist_items SET ever_shared = true, version = version + 1, updated_at = now() "
    "WHERE ever_shared = false AND ("
    "created_at < '2026-11-21T00:00:00+00' "
    "OR (checked_by_user_id IS NOT NULL "
    "AND checked_by_user_id IS DISTINCT FROM private_user_id))"
)


def upgrade() -> None:
    op.get_bind().execute(sa.text(BACKFILL_SQL))


def downgrade() -> None:
    # ever_shared is monotonic: nothing to undo
    pass
