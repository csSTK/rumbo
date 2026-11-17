"""checklist_items.quantity (optional 1..999)

Revision ID: 0035
Revises: 0034
Create Date: 2026-11-17
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0035"
down_revision: str | None = "0034"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("checklist_items", sa.Column("quantity", sa.Integer(), nullable=True))
    op.create_check_constraint(
        op.f("ck_checklist_items_quantity"),
        "checklist_items",
        "quantity IS NULL OR (quantity >= 1 AND quantity <= 999)",
    )


def downgrade() -> None:
    op.drop_constraint(op.f("ck_checklist_items_quantity"), "checklist_items", type_="check")
    op.drop_column("checklist_items", "quantity")
