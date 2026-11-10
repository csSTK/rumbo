"""budget tables: expenses, expense_shares, settlements

Revision ID: 0014
Revises: 0013
Create Date: 2026-11-09
"""

from collections.abc import Sequence

import sqlalchemy as sa
from alembic import op

revision: str = "0014"
down_revision: str | None = "0013"
branch_labels: str | Sequence[str] | None = None
depends_on: str | Sequence[str] | None = None

_TS = sa.DateTime(timezone=True)
_MEMBERS = ["trip_members.trip_id", "trip_members.user_id"]
_CURRENCY = "{c} ~ '^[A-Z]{{3}}$'"
_CATEGORIES = ("accommodation", "transport", "fuel", "food", "activities", "tolls", "other")
_SPLITS = ("none", "equal", "exact", "shares")


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


def _sync_columns() -> list[sa.Column]:  # type: ignore[type-arg]
    return [
        sa.Column("id", sa.Uuid(), nullable=False),
        sa.Column("created_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("updated_at", _TS, server_default=sa.func.now(), nullable=False),
        sa.Column("version", sa.Integer(), server_default="1", nullable=False),
        sa.Column("deleted_at", _TS, nullable=True),
    ]


def upgrade() -> None:
    op.create_table(
        "expenses",
        *_sync_columns(),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("day_id", sa.Uuid(), nullable=True),
        sa.Column("booking_id", sa.Uuid(), nullable=True),
        sa.Column("paid_by_user_id", sa.Uuid(), nullable=False),
        sa.Column("category", sa.String(20), nullable=False),
        sa.Column("amount_minor", sa.Integer(), nullable=False),
        sa.Column("currency", sa.String(3), nullable=False),
        sa.Column("amount_trip_minor", sa.Integer(), nullable=False),
        sa.Column("fx_rate", sa.Numeric(18, 8), nullable=False),
        sa.Column("spent_on", sa.Date(), nullable=False),
        sa.Column("note", sa.Text(), nullable=True),
        sa.Column("split_method", sa.String(10), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_expenses"),
        sa.UniqueConstraint("id", "trip_id", name="uq_expenses_id_trip_id"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_expenses_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["day_id"], ["days.id"], name="fk_expenses_day_id_days", ondelete="SET NULL"
        ),
        sa.ForeignKeyConstraint(
            ["booking_id"],
            ["bookings.id"],
            name="fk_expenses_booking_id_bookings",
            ondelete="SET NULL",
        ),
        sa.ForeignKeyConstraint(
            ["trip_id", "paid_by_user_id"],
            _MEMBERS,
            name="fk_expenses_trip_id_paid_by_user_id_trip_members",
            deferrable=True,
            initially="IMMEDIATE",
        ),
        sa.CheckConstraint(_in("category", _CATEGORIES), name="ck_expenses_category"),
        sa.CheckConstraint(_in("split_method", _SPLITS), name="ck_expenses_split_method"),
        sa.CheckConstraint("amount_minor >= 0", name="ck_expenses_amount_minor"),
        sa.CheckConstraint("amount_trip_minor >= 0", name="ck_expenses_amount_trip_minor"),
        sa.CheckConstraint(_CURRENCY.format(c="currency"), name="ck_expenses_currency"),
        sa.CheckConstraint("fx_rate > 0", name="ck_expenses_fx_rate"),
    )
    op.create_index("ix_expenses_trip_id", "expenses", ["trip_id"])
    op.create_index("ix_expenses_day_id", "expenses", ["day_id"])
    op.create_table(
        "expense_shares",
        sa.Column("expense_id", sa.Uuid(), nullable=False),
        sa.Column("user_id", sa.Uuid(), nullable=False),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("share_minor", sa.Integer(), nullable=False),
        sa.Column("weight", sa.Integer(), nullable=True),
        sa.PrimaryKeyConstraint("expense_id", "user_id", name="pk_expense_shares"),
        sa.ForeignKeyConstraint(
            ["expense_id", "trip_id"],
            ["expenses.id", "expenses.trip_id"],
            name="fk_expense_shares_expense_id_expenses",
            ondelete="CASCADE",
        ),
        sa.ForeignKeyConstraint(
            ["trip_id", "user_id"],
            _MEMBERS,
            name="fk_expense_shares_trip_id_user_id_trip_members",
            deferrable=True,
            initially="IMMEDIATE",
        ),
        sa.CheckConstraint("share_minor >= 0", name="ck_expense_shares_share_minor"),
        sa.CheckConstraint("weight IS NULL OR weight > 0", name="ck_expense_shares_weight"),
    )
    op.create_index("ix_expense_shares_user_id", "expense_shares", ["user_id"])
    op.create_table(
        "settlements",
        *_sync_columns(),
        sa.Column("trip_id", sa.Uuid(), nullable=False),
        sa.Column("from_user_id", sa.Uuid(), nullable=False),
        sa.Column("to_user_id", sa.Uuid(), nullable=False),
        sa.Column("amount_minor", sa.Integer(), nullable=False),
        sa.Column("currency", sa.String(3), nullable=False),
        sa.Column("settled_on", sa.Date(), nullable=False),
        sa.PrimaryKeyConstraint("id", name="pk_settlements"),
        sa.ForeignKeyConstraint(
            ["trip_id"], ["trips.id"], name="fk_settlements_trip_id_trips", ondelete="CASCADE"
        ),
        sa.ForeignKeyConstraint(
            ["trip_id", "from_user_id"],
            _MEMBERS,
            name="fk_settlements_trip_id_from_user_id_trip_members",
            deferrable=True,
            initially="IMMEDIATE",
        ),
        sa.ForeignKeyConstraint(
            ["trip_id", "to_user_id"],
            _MEMBERS,
            name="fk_settlements_trip_id_to_user_id_trip_members",
            deferrable=True,
            initially="IMMEDIATE",
        ),
        sa.CheckConstraint("amount_minor > 0", name="ck_settlements_amount_minor"),
        sa.CheckConstraint(_CURRENCY.format(c="currency"), name="ck_settlements_currency"),
        sa.CheckConstraint("from_user_id <> to_user_id", name="ck_settlements_distinct_users"),
    )
    op.create_index("ix_settlements_trip_id", "settlements", ["trip_id"])


def downgrade() -> None:
    op.drop_table("settlements")
    op.drop_table("expense_shares")
    op.drop_table("expenses")
