"""checklist_items.category: known English and German labels become preset keys

Data only. Rows whose category is a known label ('Kleidung', 'Clothes') get the stable key
('clothes'); custom text is untouched. `version` and `updated_at` are bumped so synced clients
pull the change. Downgrade is a no-op (the original wording is not recoverable).

Revision ID: 0048
Revises: 0047
Create Date: 2026-11-21
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0048"
down_revision: str | None = "0047"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

# Snapshot of rumbo.checklist.categories at this revision (label, lower case -> key).
LABELS: dict[str, tuple[str, ...]] = {
    "clothes": ("clothes", "clothing", "kleidung"),
    "toiletries": ("toiletries", "hygiene", "kulturbeutel", "toilettenartikel"),
    "health": ("health", "medication", "medicine", "first aid", "gesundheit", "medikamente"),
    "documents": ("documents", "dokumente", "papiere", "unterlagen"),
    "electronics": ("electronics", "elektronik", "technik"),
    "going_out": ("going out", "going_out", "ausgehen"),
    "outdoor": ("outdoor", "outdoors"),
    "camping": ("camping",),
    "kitchen": ("kitchen", "küche", "kueche"),
    "kids": ("kids", "children", "kinder"),
    "misc": ("misc", "miscellaneous", "other", "sonstiges", "diverses", "verschiedenes"),
}


def upgrade() -> None:
    conn = op.get_bind()
    stmt = sa.text(
        "UPDATE checklist_items SET category = :key, version = version + 1, updated_at = now() "
        "WHERE category IS NOT NULL AND category <> :key "
        "AND lower(regexp_replace(btrim(category), '\\s+', ' ', 'g')) = ANY(:labels)"
    )
    for key, labels in LABELS.items():
        conn.execute(stmt.bindparams(key=key, labels=list(labels)))


def downgrade() -> None:
    pass  # the original wording is not recoverable
