"""transport_status.checked_at: when the poll job last asked the provider

`fetched_at` is what clients show ("Updated 10:42") and syncs with the row; since an unchanged
poll no longer rewrites the row (no version bump, nothing re-synced) it is refreshed at most
every 15 minutes. `checked_at` is the server-only pacing signal of the poll cadence. NULL (rows
that exist today) falls back to `fetched_at`; no backfill needed.

Revision ID: 0083
Revises: 0082
Create Date: 2026-12-21
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0083"
down_revision: str | None = "0082"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "transport_status", sa.Column("checked_at", sa.DateTime(timezone=True), nullable=True)
    )


def downgrade() -> None:
    op.drop_column("transport_status", "checked_at")
