"""planner_runs.kind and ai_usage.feature accept 'import'

Revision ID: 0071
Revises: 0070
Create Date: 2026-12-10
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0071"
down_revision: str | None = "0070"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

RUN_OLD = ("draft", "feasibility", "reflow")
RUN_NEW = (*RUN_OLD, "import")
FEATURE_OLD = ("draft", "repair", "feasibility_text", "extraction", "chat", "reflow", "hints")
FEATURE_NEW = (*FEATURE_OLD, "import")


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN (" + ", ".join(f"'{v}'" for v in values) + ")"


def _set_checks(runs: tuple[str, ...], features: tuple[str, ...]) -> None:
    op.drop_constraint("kind", "planner_runs", type_="check")
    op.create_check_constraint("kind", "planner_runs", _in("kind", runs))
    op.drop_constraint("feature", "ai_usage", type_="check")
    op.create_check_constraint("feature", "ai_usage", _in("feature", features))


def upgrade() -> None:
    _set_checks(RUN_NEW, FEATURE_NEW)


def downgrade() -> None:
    op.execute("DELETE FROM planner_runs WHERE kind = 'import'")
    op.execute("DELETE FROM ai_usage WHERE feature = 'import'")
    _set_checks(RUN_OLD, FEATURE_OLD)
