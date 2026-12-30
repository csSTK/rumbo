import uuid
from datetime import date, datetime
from decimal import Decimal
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from rumbo.auth.schemas import CurrencyCode

Category = Literal["accommodation", "transport", "fuel", "food", "activities", "tolls", "other"]
SplitMethod = Literal["none", "equal", "exact", "shares"]
Minor = Annotated[int, Field(ge=0, le=2_000_000_000)]
Note = Annotated[str, StringConstraints(max_length=2000)]


class ShareIn(BaseModel):
    """One participant of a split.

    equal: only `user_id`. shares: `weight` (>= 1). exact: `amount_minor` in the expense's own
    currency; the amounts must add up to the expense amount.
    """

    model_config = ConfigDict(extra="forbid")

    user_id: uuid.UUID
    amount_minor: Minor | None = None
    weight: Annotated[int, Field(ge=1, le=1000)] | None = None


class ShareOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    user_id: uuid.UUID
    share_minor: int  # trip currency
    weight: int | None


class ExpenseCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Optional so offline clients can create expenses with their own id.
    id: uuid.UUID | None = None
    day_id: uuid.UUID | None = None
    booking_id: uuid.UUID | None = None
    paid_by_user_id: uuid.UUID | None = None  # default: the caller
    category: Category
    amount_minor: Minor
    currency: CurrencyCode
    spent_on: date
    note: Note | None = None
    split_method: SplitMethod = "none"
    shares: list[ShareIn] = Field(default_factory=list, max_length=100)


class ExpenseUpdate(BaseModel):
    """PATCH body: only sent fields change. Changing the amount, currency, date, payer, method or
    shares recomputes the conversion and replaces the whole share list."""

    model_config = ConfigDict(extra="forbid")

    day_id: uuid.UUID | None = None
    booking_id: uuid.UUID | None = None
    paid_by_user_id: uuid.UUID | None = None
    category: Category | None = None
    amount_minor: Minor | None = None
    currency: CurrencyCode | None = None
    spent_on: date | None = None
    note: Note | None = None
    split_method: SplitMethod | None = None
    shares: list[ShareIn] | None = Field(default=None, max_length=100)

    def model_post_init(self, __context: object) -> None:
        for field in (
            "paid_by_user_id",
            "category",
            "amount_minor",
            "currency",
            "spent_on",
            "split_method",
            "shares",
        ):
            if field in self.model_fields_set and getattr(self, field) is None:
                raise ValueError(f"{field} must not be null")


class ExpenseOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    trip_id: uuid.UUID
    day_id: uuid.UUID | None
    booking_id: uuid.UUID | None
    paid_by_user_id: uuid.UUID
    category: str
    amount_minor: int
    currency: str
    amount_trip_minor: int
    fx_rate: Decimal
    spent_on: date
    note: str | None
    split_method: str
    shares: list[ShareOut]
    version: int
    created_at: datetime
    updated_at: datetime


class SettlementCreate(BaseModel):
    """A payment between two members, in the trip currency (the server sets `currency`)."""

    model_config = ConfigDict(extra="forbid")

    id: uuid.UUID | None = None
    from_user_id: uuid.UUID
    to_user_id: uuid.UUID
    amount_minor: Annotated[int, Field(ge=1, le=2_000_000_000)]
    settled_on: date


class SettlementOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    trip_id: uuid.UUID
    from_user_id: uuid.UUID
    to_user_id: uuid.UUID
    amount_minor: int
    currency: str
    settled_on: date
    version: int
    created_at: datetime
    updated_at: datetime


class BalanceOut(BaseModel):
    user_id: uuid.UUID
    balance_minor: int  # positive: owed to them, negative: they owe


class TransferOut(BaseModel):
    from_user_id: uuid.UUID
    to_user_id: uuid.UUID
    amount_minor: int


class BalancesOut(BaseModel):
    currency: str
    balances: list[BalanceOut]
    suggestions: list[TransferOut]


class BudgetRateOut(BaseModel):
    """ECB rate from the daily budget's currency to the trip currency (units of `to` per 1 of
    `from`, major units). Read-only; the device keeps the last one to compare offline."""

    from_currency: str
    to_currency: str
    rate: Decimal
    rate_date: date | None  # publication date of the ECB rate used; None when no conversion
