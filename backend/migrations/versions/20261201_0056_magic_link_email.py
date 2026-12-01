"""magic_link_tokens.email: accounts are created when the link is used

A login link for an address without an account no longer creates the user row up front: the token
carries the (normalized) email and `user_id` is optional. Links already issued keep their
`user_id`. Downgrade deletes the links that have no user (they cannot be expressed without it).

Revision ID: 0056
Revises: 0055
Create Date: 2026-12-01
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0056"
down_revision: str | None = "0055"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("magic_link_tokens", sa.Column("email", sa.String(length=320), nullable=True))
    op.alter_column("magic_link_tokens", "user_id", existing_type=sa.Uuid(), nullable=True)
    op.create_check_constraint(
        "ck_magic_link_tokens_user_or_email",
        "magic_link_tokens",
        "user_id IS NOT NULL OR email IS NOT NULL",
    )


def downgrade() -> None:
    op.drop_constraint("ck_magic_link_tokens_user_or_email", "magic_link_tokens", type_="check")
    op.execute("DELETE FROM magic_link_tokens WHERE user_id IS NULL")
    op.alter_column("magic_link_tokens", "user_id", existing_type=sa.Uuid(), nullable=False)
    op.drop_column("magic_link_tokens", "email")
