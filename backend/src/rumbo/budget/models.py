"""Budget tables: expenses, expense_shares, settlements.

Amounts are integers in minor units. "Participants only" is enforced by the database with composite
foreign keys `(trip_id, user_id) -> trip_participants` (everyone who ever was a member, kept after
they leave), so payer, share holders and settlement parties must belong to the row's own trip.
A member with a zero balance may leave or be removed: the `trip_members` row goes (all access
ends), the participant row and the budget rows stay, and they are shown as a former member.
The participant FKs are DEFERRABLE INITIALLY IMMEDIATE (as booking_travellers).
Any hard-delete path that removes a whole trip must run `SET CONSTRAINTS ALL DEFERRED` before the
delete, or delete the budget rows first. No such path exists in the app today; the budget tests
exercise the deferred delete.

Sync: Expense and Settlement are synced rows (SyncMixin). ExpenseShare has no sync columns of its
own; shares sync as part of their expense. Any share change bumps the expense's `version`, and the
expense payload carries its full share list (replace-all on write).
"""

import uuid
from datetime import date
from decimal import Decimal

from sqlalchemy import (
    CheckConstraint,
    Date,
    ForeignKey,
    ForeignKeyConstraint,
    Numeric,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy.orm import Mapped, mapped_column, relationship

from rumbo.common.db import Base, SyncMixin

EXPENSE_CATEGORIES = (
    "accommodation",
    "transport",
    "fuel",
    "food",
    "activities",
    "tolls",
    "other",
)
SPLIT_METHODS = ("none", "equal", "exact", "shares")


def _in(column: str, values: tuple[str, ...]) -> str:
    return f"{column} IN ({', '.join(repr(v) for v in values)})"


_CURRENCY = "{c} ~ '^[A-Z]{{3}}$'"


class Expense(SyncMixin, Base):
    __tablename__ = "expenses"
    __table_args__ = (
        CheckConstraint(_in("category", EXPENSE_CATEGORIES), name="category"),
        CheckConstraint(_in("split_method", SPLIT_METHODS), name="split_method"),
        CheckConstraint("amount_minor >= 0", name="amount_minor"),
        CheckConstraint("amount_trip_minor >= 0", name="amount_trip_minor"),
        CheckConstraint(_CURRENCY.format(c="currency"), name="currency"),
        CheckConstraint("fx_rate > 0", name="fx_rate"),
        # Target of the shares' (expense_id, trip_id) FK, so a share can't name another trip.
        UniqueConstraint("id", "trip_id", name="uq_expenses_id_trip_id"),
        ForeignKeyConstraint(
            ["trip_id", "paid_by_user_id"],
            ["trip_participants.trip_id", "trip_participants.user_id"],
            name="fk_expenses_trip_id_paid_by_user_id_trip_participants",
            deferrable=True,
            initially="IMMEDIATE",
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), index=True
    )
    day_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("days.id", ondelete="SET NULL"), default=None, index=True
    )
    booking_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("bookings.id", ondelete="SET NULL"), default=None
    )
    paid_by_user_id: Mapped[uuid.UUID]
    category: Mapped[str] = mapped_column(String(20))
    amount_minor: Mapped[int]
    currency: Mapped[str] = mapped_column(String(3))
    amount_trip_minor: Mapped[int]
    fx_rate: Mapped[Decimal] = mapped_column(Numeric(18, 8))
    spent_on: Mapped[date] = mapped_column(Date)
    note: Mapped[str | None] = mapped_column(Text, default=None)
    split_method: Mapped[str] = mapped_column(String(10))
    # Read-only view of the share rows; writes go through explicit statements in the service.
    shares: Mapped[list[ExpenseShare]] = relationship(
        "ExpenseShare",
        primaryjoin="Expense.id == foreign(ExpenseShare.expense_id)",
        order_by="ExpenseShare.user_id",
        viewonly=True,
        lazy="selectin",
    )


class ExpenseShare(Base):
    """Synced as part of its expense (no version/deleted_at of its own)."""

    __tablename__ = "expense_shares"
    __table_args__ = (
        CheckConstraint("share_minor >= 0", name="share_minor"),
        CheckConstraint("weight IS NULL OR weight > 0", name="weight"),
        ForeignKeyConstraint(
            ["expense_id", "trip_id"],
            ["expenses.id", "expenses.trip_id"],
            name="fk_expense_shares_expense_id_expenses",
            ondelete="CASCADE",
        ),
        ForeignKeyConstraint(
            ["trip_id", "user_id"],
            ["trip_participants.trip_id", "trip_participants.user_id"],
            name="fk_expense_shares_trip_id_user_id_trip_participants",
            deferrable=True,
            initially="IMMEDIATE",
        ),
    )

    expense_id: Mapped[uuid.UUID] = mapped_column(primary_key=True)
    user_id: Mapped[uuid.UUID] = mapped_column(primary_key=True, index=True)
    trip_id: Mapped[uuid.UUID]
    share_minor: Mapped[int]
    weight: Mapped[int | None] = mapped_column(default=None)


class Settlement(SyncMixin, Base):
    __tablename__ = "settlements"
    __table_args__ = (
        CheckConstraint("amount_minor > 0", name="amount_minor"),
        CheckConstraint(_CURRENCY.format(c="currency"), name="currency"),
        CheckConstraint("from_user_id <> to_user_id", name="distinct_users"),
        ForeignKeyConstraint(
            ["trip_id", "from_user_id"],
            ["trip_participants.trip_id", "trip_participants.user_id"],
            name="fk_settlements_trip_id_from_user_id_trip_participants",
            deferrable=True,
            initially="IMMEDIATE",
        ),
        ForeignKeyConstraint(
            ["trip_id", "to_user_id"],
            ["trip_participants.trip_id", "trip_participants.user_id"],
            name="fk_settlements_trip_id_to_user_id_trip_participants",
            deferrable=True,
            initially="IMMEDIATE",
        ),
    )

    trip_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("trips.id", ondelete="CASCADE"), index=True
    )
    from_user_id: Mapped[uuid.UUID]
    to_user_id: Mapped[uuid.UUID]
    amount_minor: Mapped[int]
    currency: Mapped[str] = mapped_column(String(3))
    settled_on: Mapped[date] = mapped_column(Date)


class FxRate(Base):
    """Cache of ECB daily reference rates: units of `currency` per 1 EUR on `rate_date`."""

    __tablename__ = "fx_rates"
    __table_args__ = (
        CheckConstraint(_CURRENCY.format(c="currency"), name="currency"),
        CheckConstraint("rate > 0", name="rate"),
    )

    rate_date: Mapped[date] = mapped_column(Date, primary_key=True)
    currency: Mapped[str] = mapped_column(String(3), primary_key=True)
    rate: Mapped[Decimal] = mapped_column(Numeric(18, 8))


class FxFetch(Base):
    """One row per day and kind ('daily' | 'history') an upstream fetch was attempted, success or
    not: the once-a-day throttle."""

    __tablename__ = "fx_fetches"

    fetch_date: Mapped[date] = mapped_column(Date, primary_key=True)
    kind: Mapped[str] = mapped_column(String(10), primary_key=True)
