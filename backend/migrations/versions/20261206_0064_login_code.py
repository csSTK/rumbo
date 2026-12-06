"""magic_link_tokens: device nonce, device hint and login code columns

Revision ID: 0064
Revises: 0063
Create Date: 2026-12-06
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0064"
down_revision: str | None = "0063"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("magic_link_tokens", sa.Column("nonce_hash", sa.String(64), nullable=True))
    op.add_column("magic_link_tokens", sa.Column("device_hint", sa.String(80), nullable=True))
    op.add_column("magic_link_tokens", sa.Column("code_hash", sa.String(64), nullable=True))
    op.add_column(
        "magic_link_tokens", sa.Column("code_expires_at", sa.DateTime(timezone=True), nullable=True)
    )
    op.add_column(
        "magic_link_tokens",
        sa.Column("code_attempts", sa.Integer(), server_default="0", nullable=False),
    )
    op.create_index(
        op.f("ix_magic_link_tokens_nonce_hash"), "magic_link_tokens", ["nonce_hash"], unique=False
    )


def downgrade() -> None:
    op.drop_index(op.f("ix_magic_link_tokens_nonce_hash"), table_name="magic_link_tokens")
    for column in ("code_attempts", "code_expires_at", "code_hash", "device_hint", "nonce_hash"):
        op.drop_column("magic_link_tokens", column)
