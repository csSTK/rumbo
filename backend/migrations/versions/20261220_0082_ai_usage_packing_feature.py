"""ai_usage.feature accepts 'packing'

Packing suggestions are metered under their own key (and RUMBO_AI_LIMIT_PACKING) instead of
sharing 'hints'. Usage already recorded as 'hints' for packing suggestions stays 'hints': it
cannot be told apart from other hints and is only reporting history.

The downgrade maps 'packing' rows back to 'hints' (the key they were recorded under before),
so no usage is lost and the old CHECK holds.

Revision ID: 0082
Revises: 0081
Create Date: 2026-12-20
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0082"
down_revision: str | None = "0081"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

OLD = ("draft", "repair", "feasibility_text", "extraction", "chat", "reflow", "hints", "import")
NEW = (*OLD, "packing")


def _in(values: tuple[str, ...]) -> str:
    return "feature IN (" + ", ".join(f"'{v}'" for v in values) + ")"


def _set_check(values: tuple[str, ...]) -> None:
    op.drop_constraint("feature", "ai_usage", type_="check")
    op.create_check_constraint("feature", "ai_usage", _in(values))


def upgrade() -> None:
    _set_check(NEW)


def downgrade() -> None:
    op.execute("UPDATE ai_usage SET feature = 'hints' WHERE feature = 'packing'")
    _set_check(OLD)
