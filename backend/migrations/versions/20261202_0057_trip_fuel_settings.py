"""trips.fuel_*: fuel consumption and price for the road-trip fuel estimate

All columns are nullable; a trip without fuel settings gets no fuel estimate. The price and its
currency are set together (CHECK). `fuel_price_trip` and `fuel_price_rate_date` are server-owned:
the price converted into the trip currency at the ECB rate of `fuel_price_rate_date`.

Revision ID: 0057
Revises: 0056
Create Date: 2026-12-02
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0057"
down_revision: str | None = "0056"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None


def upgrade() -> None:
    op.add_column("trips", sa.Column("fuel_consumption_per_100", sa.Numeric(6, 2), nullable=True))
    op.add_column("trips", sa.Column("fuel_price", sa.Numeric(10, 4), nullable=True))
    op.add_column("trips", sa.Column("fuel_price_currency", sa.String(length=3), nullable=True))
    op.add_column("trips", sa.Column("fuel_price_trip", sa.Numeric(14, 6), nullable=True))
    op.add_column("trips", sa.Column("fuel_price_rate_date", sa.Date(), nullable=True))
    op.create_check_constraint(
        "ck_trips_fuel_consumption_per_100",
        "trips",
        "fuel_consumption_per_100 IS NULL OR "
        "(fuel_consumption_per_100 > 0 AND fuel_consumption_per_100 <= 100)",
    )
    op.create_check_constraint(
        "ck_trips_fuel_price",
        "trips",
        "fuel_price IS NULL OR fuel_price > 0",
    )
    op.create_check_constraint(
        "ck_trips_fuel_price_currency_pair",
        "trips",
        "(fuel_price IS NULL) = (fuel_price_currency IS NULL)",
    )


def downgrade() -> None:
    op.drop_constraint("ck_trips_fuel_price_currency_pair", "trips", type_="check")
    op.drop_constraint("ck_trips_fuel_price", "trips", type_="check")
    op.drop_constraint("ck_trips_fuel_consumption_per_100", "trips", type_="check")
    op.drop_column("trips", "fuel_price_rate_date")
    op.drop_column("trips", "fuel_price_trip")
    op.drop_column("trips", "fuel_price_currency")
    op.drop_column("trips", "fuel_price")
    op.drop_column("trips", "fuel_consumption_per_100")
