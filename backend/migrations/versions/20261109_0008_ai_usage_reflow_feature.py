"""ai_usage.feature accepts 'reflow'

Revision ID: 0008
Revises: 0007
Create Date: 2026-11-09
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0008"
down_revision: str | None = "0007"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

OLD = ("draft", "repair", "feasibility_text", "extraction", "chat")
NEW = (*OLD, "reflow")


def _in(values: tuple[str, ...]) -> str:
    return "feature IN (" + ", ".join(f"'{v}'" for v in values) + ")"


def upgrade() -> None:
    op.drop_constraint("ck_ai_usage_feature", "ai_usage", type_="check")
    op.create_check_constraint("ck_ai_usage_feature", "ai_usage", _in(NEW))


def downgrade() -> None:
    op.execute("DELETE FROM ai_usage WHERE feature = 'reflow'")
    op.drop_constraint("ck_ai_usage_feature", "ai_usage", type_="check")
    op.create_check_constraint("ck_ai_usage_feature", "ai_usage", _in(OLD))
