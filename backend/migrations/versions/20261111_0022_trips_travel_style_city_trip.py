"""trips.travel_style: allow city_trip

Revision ID: 0022
Revises: 0021
Create Date: 2026-11-11
"""

from collections.abc import Sequence

from alembic import op

revision: str = "0022"
down_revision: str | None = "0021"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_NAME = "ck_trips_travel_style"


def upgrade() -> None:
    op.drop_constraint(_NAME, "trips", type_="check")
    op.create_check_constraint(
        _NAME, "trips", "travel_style IN ('road_trip', 'backpacking', 'city_trip')"
    )


def downgrade() -> None:
    # Narrowing the constraint would fail obscurely (or lose data) with city_trip rows present.
    conn = op.get_bind()
    if conn.exec_driver_sql("SELECT 1 FROM trips WHERE travel_style = 'city_trip' LIMIT 1").first():
        raise RuntimeError(
            "Cannot downgrade: trips with travel_style 'city_trip' exist. "
            "Change or delete them first."
        )
    op.drop_constraint(_NAME, "trips", type_="check")
    op.create_check_constraint(_NAME, "trips", "travel_style IN ('road_trip', 'backpacking')")
