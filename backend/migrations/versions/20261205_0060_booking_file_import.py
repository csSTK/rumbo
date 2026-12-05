"""booking file import: inbound_emails kind and file metadata, booking source 'file'

Adds inbound_emails.kind ('email' | 'file', existing rows become 'email') and the nullable file
metadata columns (sanitised display name, content type, size), and widens ck_bookings_source to
accept 'file'. Schema only.

Downgrade deletes nothing: it fails loudly while 'file' bookings or 'file' inbound rows exist, so
no data is lost silently.

Revision ID: 0060
Revises: 0059
Create Date: 2026-12-05
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0060"
down_revision: str | None = "0059"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column(
        "inbound_emails",
        sa.Column("kind", sa.String(10), server_default="email", nullable=False),
    )
    op.add_column("inbound_emails", sa.Column("file_name", sa.Text(), nullable=True))
    op.add_column("inbound_emails", sa.Column("file_content_type", sa.String(64), nullable=True))
    op.add_column("inbound_emails", sa.Column("file_size", sa.BigInteger(), nullable=True))
    op.create_check_constraint(
        "ck_inbound_emails_kind", "inbound_emails", "kind IN ('email', 'file')"
    )
    op.drop_constraint("ck_bookings_source", "bookings", type_="check")
    op.create_check_constraint(
        "ck_bookings_source", "bookings", "source IN ('manual', 'email', 'file')"
    )


def downgrade() -> None:
    bind = op.get_bind()
    files = bind.execute(sa.text("SELECT count(*) FROM bookings WHERE source = 'file'")).scalar()
    kinds = bind.execute(
        sa.text("SELECT count(*) FROM inbound_emails WHERE kind = 'file'")
    ).scalar()
    if files or kinds:
        raise RuntimeError(
            "Cannot downgrade 0060: file-imported bookings or inbound files exist. "
            "Delete them first; this migration never deletes data."
        )
    op.drop_constraint("ck_bookings_source", "bookings", type_="check")
    op.create_check_constraint("ck_bookings_source", "bookings", "source IN ('manual', 'email')")
    op.drop_constraint("ck_inbound_emails_kind", "inbound_emails", type_="check")
    op.drop_column("inbound_emails", "file_size")
    op.drop_column("inbound_emails", "file_content_type")
    op.drop_column("inbound_emails", "file_name")
    op.drop_column("inbound_emails", "kind")
