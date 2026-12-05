"""notifications.kind allows poll_started

Revision ID: 0063
Revises: 0062
Create Date: 2026-12-05
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0063"
down_revision: str | None = "0062"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_OLD = (
    "transport_delay",
    "transport_cancelled",
    "platform_change",
    "connection_at_risk",
    "booking_imported",
    "settle_up",
    "document_expiring",
    "poll_closed",
    "trip_invite",
)


def _check(kinds: tuple[str, ...]) -> str:
    return "kind IN (" + ", ".join(repr(k) for k in kinds) + ")"


def upgrade() -> None:
    op.drop_constraint("kind", "notifications", type_="check")
    op.create_check_constraint("kind", "notifications", _check((*_OLD, "poll_started")))


def downgrade() -> None:
    op.execute("DELETE FROM notifications WHERE kind = 'poll_started'")
    op.drop_constraint("kind", "notifications", type_="check")
    op.create_check_constraint("kind", "notifications", _check(_OLD))
