"""Upload sizes for the per-user storage quota

`bookings.attachment_size` and `bookings.attachment_user_id` (who uploaded it, whose quota it counts
against) and `journal_photos.size` (photo plus thumbnail bytes) are new. Files stored before this
migration keep a null/zero size, so they are not counted against the quota (the storage directory
is not reachable from a migration); documents already carry `size`.

Revision ID: 0055
Revises: 0054
Create Date: 2026-12-01
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0055"
down_revision: str | None = "0054"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("bookings", sa.Column("attachment_size", sa.BigInteger(), nullable=True))
    op.add_column(
        "bookings",
        sa.Column(
            "attachment_user_id",
            sa.Uuid(),
            sa.ForeignKey("users.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    op.create_index("ix_bookings_attachment_user_id", "bookings", ["attachment_user_id"])
    op.add_column(
        "journal_photos",
        sa.Column("size", sa.BigInteger(), nullable=False, server_default="0"),
    )
    op.create_index("ix_journal_photos_uploader_user_id", "journal_photos", ["uploader_user_id"])


def downgrade() -> None:
    op.drop_index("ix_journal_photos_uploader_user_id", table_name="journal_photos")
    op.drop_column("journal_photos", "size")
    op.drop_index("ix_bookings_attachment_user_id", table_name="bookings")
    op.drop_column("bookings", "attachment_user_id")
    op.drop_column("bookings", "attachment_size")
