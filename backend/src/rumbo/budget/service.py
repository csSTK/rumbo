"""Expenses of a trip, converted to the trip currency and split among members.

Trip currency: `Trip.currency`, set at creation (the owner's home currency) and locked once the
trip has expenses or settlements, so balances never mix currencies. Every amount-bearing field
of an expense stored in the trip currency (`amount_trip_minor`, the shares) is derived from
`amount_minor` at the FX rate of `spent_on`; the rate used is stored in `fx_rate`.

Shares are written replace-all. Because share rows carry no version, every write that touches
them also touches the expense row, so its `version` (and `updated_at`) bumps and sync clients
re-pull the expense together with its full share list.
"""

import uuid
from datetime import UTC, date, datetime
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import HTTPException, status
from sqlalchemy import delete, exists, func, or_, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking
from rumbo.budget.balances import ExpenseFlow, Transfer, compute_balances, suggest_transfers
from rumbo.budget.fx import convert
from rumbo.budget.models import Expense, ExpenseShare, Settlement
from rumbo.budget.schemas import (
    BalanceOut,
    BalancesOut,
    ExpenseCreate,
    ExpenseOut,
    ExpenseUpdate,
    SettlementCreate,
    SettlementOut,
    ShareIn,
    TransferOut,
)
from rumbo.budget.splits import SplitError, allocate, split_equal, split_exact, split_shares
from rumbo.common.errors import CodedHTTPException
from rumbo.integrations.fx import RateSource
from rumbo.trips.access import TripAccess
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Day, DayAbsence, Trip, TripMember
from rumbo.trips.ordering import invalid

# Fields whose change recomputes the conversion and the shares.
_FINANCIAL = frozenset(
    {"amount_minor", "currency", "spent_on", "paid_by_user_id", "split_method", "shares"}
)
_PLAIN = ("day_id", "booking_id", "category", "note")


class _FormerMemberEntry(CodedHTTPException):
    def __init__(self) -> None:
        super().__init__(
            status.HTTP_409_CONFLICT,
            "former_member_entry",
            "This entry involves someone who left the trip; the change would shift their balance.",
        )


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Expense not found")


async def trip_currency(db: AsyncSession, trip: Trip) -> str:
    return trip.currency


async def trip_has_entries(db: AsyncSession, trip_id: uuid.UUID) -> bool:
    """Any expense or settlement of the trip, soft-deleted rows included: they keep amounts in
    the old currency, so the trip currency stays locked."""
    return bool(
        await db.scalar(
            select(
                or_(
                    exists().where(Expense.trip_id == trip_id),
                    exists().where(Settlement.trip_id == trip_id),
                )
            )
        )
    )


async def _member_ids(db: AsyncSession, trip_id: uuid.UUID) -> set[uuid.UUID]:
    rows = await db.scalars(select(TripMember.user_id).where(TripMember.trip_id == trip_id))
    return set(rows)


async def _check_day(db: AsyncSession, trip_id: uuid.UUID, day_id: uuid.UUID | None) -> None:
    if day_id is None:
        return
    found = await db.scalar(
        select(Day.id).where(Day.id == day_id, Day.trip_id == trip_id, Day.deleted_at.is_(None))
    )
    if found is None:
        raise invalid("day_id must be a day of this trip")


async def _check_booking(
    db: AsyncSession, trip_id: uuid.UUID, booking_id: uuid.UUID | None
) -> None:
    if booking_id is None:
        return
    found = await db.scalar(
        select(Booking.id).where(
            Booking.id == booking_id, Booking.trip_id == trip_id, Booking.deleted_at.is_(None)
        )
    )
    if found is None:
        raise invalid("booking_id must be a booking of this trip")


async def _check_booking_free(
    db: AsyncSession, booking_id: uuid.UUID | None, *, except_expense: uuid.UUID | None = None
) -> None:
    """409 `booking_expense_exists` while another live expense links to the booking. Call
    under the trip lock so two writers cannot both pass."""
    if booking_id is None:
        return
    query = select(Expense.id).where(Expense.booking_id == booking_id, Expense.deleted_at.is_(None))
    if except_expense is not None:
        query = query.where(Expense.id != except_expense)
    if await db.scalar(query.limit(1)) is not None:
        raise CodedHTTPException(
            409, "booking_expense_exists", "This booking already has an expense"
        )


async def _split(
    *,
    method: str,
    total: int,
    original_total: int,
    payer: uuid.UUID,
    shares_in: list[ShareIn],
    members: set[uuid.UUID],
    kept: frozenset[uuid.UUID] = frozenset(),
    proportional: bool = False,
) -> dict[uuid.UUID, tuple[int, int | None]]:
    """The shares as `{user_id: (share_minor, weight)}`; 422 for an invalid split.

    `proportional`: exact amounts that are already in the trip currency from an earlier write
    are used as weights without the sum check (the total may have changed through the rate).
    `kept`: former members an edited expense already names; they may stay payer or share holder
    but are never added by default.
    """
    allowed = members | kept
    if payer not in allowed:
        raise invalid("paid_by_user_id must be a trip member")
    if method == "none":
        if shares_in:
            raise invalid("split_method 'none' takes no shares")
        return {}
    users = [s.user_id for s in shares_in]
    if len(set(users)) != len(users):
        raise invalid("a member can appear only once in shares")
    if not set(users) <= allowed:
        raise invalid("shares can only name trip members")
    try:
        if method == "equal":
            participants = users or sorted(members, key=str)
            return {u: (v, None) for u, v in split_equal(total, participants, payer).items()}
        if method == "shares":
            if not shares_in or any(s.weight is None for s in shares_in):
                raise invalid("split_method 'shares' needs a weight for every member")
            weights = {s.user_id: s.weight or 1 for s in shares_in}
            return {u: (v, weights[u]) for u, v in split_shares(total, weights, payer).items()}
        if not shares_in or any(s.amount_minor is None for s in shares_in):
            raise invalid("split_method 'exact' needs an amount for every member")
        amounts = {s.user_id: s.amount_minor or 0 for s in shares_in}
        if proportional:
            return {u: (v, None) for u, v in allocate(total, amounts, payer).items()}
        exact = split_exact(total, amounts, payer, amounts_total=original_total)
        return {u: (v, None) for u, v in exact.items()}
    except SplitError as error:
        raise invalid(str(error)) from None


async def _replace_shares(
    db: AsyncSession, expense: Expense, shares: dict[uuid.UUID, tuple[int, int | None]]
) -> None:
    await db.execute(delete(ExpenseShare).where(ExpenseShare.expense_id == expense.id))
    for user_id, (share_minor, weight) in shares.items():
        db.add(
            ExpenseShare(
                expense_id=expense.id,
                user_id=user_id,
                trip_id=expense.trip_id,
                share_minor=share_minor,
                weight=weight,
            )
        )


async def _load(db: AsyncSession, trip_id: uuid.UUID, expense_id: uuid.UUID) -> Expense:
    expense = await db.scalar(
        select(Expense)
        .where(Expense.id == expense_id, Expense.trip_id == trip_id, Expense.deleted_at.is_(None))
        .execution_options(populate_existing=True)
    )
    if expense is None:
        raise _not_found()
    return expense


async def list_expenses(
    db: AsyncSession, trip_id: uuid.UUID, day_id: uuid.UUID | None, category: str | None
) -> list[ExpenseOut]:
    query = select(Expense).where(Expense.trip_id == trip_id, Expense.deleted_at.is_(None))
    if day_id is not None:
        query = query.where(Expense.day_id == day_id)
    if category is not None:
        query = query.where(Expense.category == category)
    rows = await db.scalars(query.order_by(Expense.spent_on, Expense.created_at, Expense.id))
    return [ExpenseOut.model_validate(e) for e in rows]


async def get_expense(db: AsyncSession, trip_id: uuid.UUID, expense_id: uuid.UUID) -> ExpenseOut:
    return ExpenseOut.model_validate(await _load(db, trip_id, expense_id))


async def create_expense(
    db: AsyncSession, access: TripAccess, body: ExpenseCreate, source: RateSource | None = None
) -> ExpenseOut:
    trip = access.trip
    payer = body.paid_by_user_id or access.user.id
    # Trip row first (as remove_member does) so a concurrent removal cannot slip in between
    # the membership check and the share insert.
    await lock_trip(db, trip.id)
    await _check_day(db, trip.id, body.day_id)
    await _check_booking(db, trip.id, body.booking_id)
    await _check_booking_free(db, body.booking_id)
    members = await _member_ids(db, trip.id)
    conversion = await convert(
        db,
        body.amount_minor,
        body.currency,
        await trip_currency(db, trip),
        body.spent_on,
        source=source,
    )
    shares = await _split(
        method=body.split_method,
        total=conversion.amount_minor,
        original_total=body.amount_minor,
        payer=payer,
        shares_in=body.shares,
        members=members,
    )
    expense = Expense(
        trip_id=trip.id,
        day_id=body.day_id,
        booking_id=body.booking_id,
        paid_by_user_id=payer,
        category=body.category,
        amount_minor=body.amount_minor,
        currency=body.currency,
        amount_trip_minor=conversion.amount_minor,
        fx_rate=conversion.rate,
        spent_on=body.spent_on,
        note=body.note,
        split_method=body.split_method,
    )
    if body.id is not None:
        expense.id = body.id
    db.add(expense)
    try:
        await db.flush()
    except IntegrityError as error:
        await db.rollback()
        if "pk_expenses" in str(error.orig):
            raise HTTPException(
                status.HTTP_409_CONFLICT, "An expense with this id exists"
            ) from None
        raise invalid("The payer, day or trip reference is invalid") from None
    await _replace_shares(db, expense, shares)
    await db.commit()
    return ExpenseOut.model_validate(await _load(db, trip.id, expense.id))


_BOOKING_CATEGORY = {
    "accommodation": "accommodation",
    "campsite": "accommodation",
    "flight": "transport",
    "train": "transport",
    "bus": "transport",
    "ferry": "transport",
    "car_rental": "transport",
    "activity": "activities",
}


def _booking_date(booking: Booking, trip: Trip) -> date:
    """The booking's local start date (its IANA zone, UTC fallback); without a start the trip's
    first day, else today (UTC)."""
    if booking.starts_at is None:
        return trip.start_date or datetime.now(UTC).date()
    zone: ZoneInfo | None = None
    if booking.timezone:
        try:
            zone = ZoneInfo(booking.timezone)
        except ZoneInfoNotFoundError, ValueError:
            zone = None
    return booking.starts_at.astimezone(zone or UTC).date()


async def _day_participants(db: AsyncSession, trip: Trip, on: date) -> list[uuid.UUID]:
    """Members not marked absent on the trip day dated `on`; all members when that date has no day
    or nobody would be left (the offline `bookingExpenseInput` rule)."""
    members = await _member_ids(db, trip.id)
    if trip.start_date is not None:
        position = (on - trip.start_date).days
        day_id = await db.scalar(
            select(Day.id).where(
                Day.trip_id == trip.id, Day.position == position, Day.deleted_at.is_(None)
            )
        )
        if day_id is not None:
            absent = set(
                await db.scalars(
                    select(DayAbsence.user_id).where(
                        DayAbsence.day_id == day_id, DayAbsence.deleted_at.is_(None)
                    )
                )
            )
            members = (members - absent) or members
    return sorted(members, key=str)


async def create_expense_from_booking(
    db: AsyncSession,
    access: TripAccess,
    booking_id: uuid.UUID,
    source: RateSource | None = None,
) -> ExpenseOut:
    """An expense from the booking's price: paid by the caller, dated on the booking's local
    start date, split equally among the booking's travellers, else among the participants of the
    trip day on that date (all members when nobody or no one is absent, or the date has no day).
    422 `booking_no_price` without a price, 409 `booking_expense_exists` while a live expense
    already links to the booking."""
    trip = access.trip
    await lock_trip(db, trip.id)
    booking = await db.scalar(
        select(Booking)
        .where(Booking.id == booking_id, Booking.trip_id == trip.id, Booking.deleted_at.is_(None))
        .execution_options(populate_existing=True)
    )
    if booking is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Booking not found")
    if booking.price_minor is None or booking.currency is None:
        raise CodedHTTPException(422, "booking_no_price", "The booking has no price")
    await _check_booking_free(db, booking.id)
    spent_on = _booking_date(booking, trip)
    travellers = [t.user_id for t in booking.travellers] or await _day_participants(
        db, trip, spent_on
    )
    body = ExpenseCreate(
        booking_id=booking.id,
        category=_BOOKING_CATEGORY.get(booking.type, "other"),
        amount_minor=booking.price_minor,
        currency=booking.currency,
        spent_on=spent_on,
        note=booking.provider,
        split_method="equal",
        shares=[ShareIn(user_id=u) for u in travellers],
    )
    return await create_expense(db, access, body, source)


def _derived_shares(expense: Expense, method: str, current: dict[uuid.UUID, int | None]) -> Any:
    """Share input rebuilt from the stored shares when an update does not resend them."""
    if method == "equal":
        return [ShareIn(user_id=u) for u in current]
    if method == "shares":
        return [ShareIn(user_id=u, weight=w) for u, w in current.items() if w is not None]
    return []


async def update_expense(
    db: AsyncSession,
    access: TripAccess,
    expense_id: uuid.UUID,
    body: ExpenseUpdate,
    source: RateSource | None = None,
) -> ExpenseOut:
    trip = access.trip
    await lock_trip(db, trip.id)  # trip row before the expense row
    # Lock the expense so concurrent updates serialize and the version check stays sound.
    await db.execute(select(Expense.id).where(Expense.id == expense_id).with_for_update())
    expense = await _load(db, trip.id, expense_id)
    sent = body.model_fields_set

    if "day_id" in sent:
        await _check_day(db, trip.id, body.day_id)
    if "booking_id" in sent:
        await _check_booking(db, trip.id, body.booking_id)
        if body.booking_id != expense.booking_id:
            await _check_booking_free(db, body.booking_id, except_expense=expense.id)
    for field in _PLAIN:
        if field in sent:
            setattr(expense, field, getattr(body, field))

    if sent & _FINANCIAL:
        amount = body.amount_minor if body.amount_minor is not None else expense.amount_minor
        currency = body.currency or expense.currency
        spent_on: date = body.spent_on if "spent_on" in sent and body.spent_on else expense.spent_on
        payer = body.paid_by_user_id or expense.paid_by_user_id
        method = body.split_method or expense.split_method
        conversion = await convert(
            db, amount, currency, await trip_currency(db, trip), spent_on, source=source
        )
        stored = {s.user_id: s.weight for s in sorted(expense.shares, key=lambda s: str(s.user_id))}
        proportional = False
        if "shares" in sent and body.shares is not None:
            shares_in = body.shares
        elif method == "exact" and expense.split_method == "exact":
            # Rebuild from the stored trip-currency shares: keep their proportions.
            shares_in = [
                ShareIn(user_id=s.user_id, amount_minor=s.share_minor) for s in expense.shares
            ]
            same_money = amount == expense.amount_minor and currency == expense.currency
            proportional = True
            if not same_money:
                raise invalid(
                    "send shares again when the amount or currency of an exact split changes"
                )
        else:
            shares_in = _derived_shares(expense, method, stored)
        shares = await _split(
            method=method,
            total=conversion.amount_minor,
            original_total=amount,
            payer=payer,
            shares_in=shares_in,
            members=await _member_ids(db, trip.id),
            kept=frozenset({expense.paid_by_user_id, *(s.user_id for s in expense.shares)}),
            proportional=proportional,
        )
        expense.amount_minor = amount
        expense.currency = currency
        expense.spent_on = spent_on
        expense.paid_by_user_id = payer
        expense.split_method = method
        expense.amount_trip_minor = conversion.amount_minor
        expense.fx_rate = conversion.rate
        # Touch the row so the version bumps even when only the shares changed.
        expense.updated_at = func.now()
        await _replace_shares(db, expense, shares)
        await _check_former_members_settled(db, trip.id)

    await db.commit()
    return ExpenseOut.model_validate(await _load(db, trip.id, expense_id))


async def delete_expense(db: AsyncSession, access: TripAccess, expense_id: uuid.UUID) -> None:
    """Soft delete; deleting an already deleted expense is a no-op."""
    expense = await db.scalar(
        select(Expense)
        .where(Expense.id == expense_id, Expense.trip_id == access.trip.id)
        .with_for_update()
    )
    if expense is None:
        raise _not_found()
    if expense.deleted_at is None:
        expense.deleted_at = func.now()
        await _check_former_members_settled(db, access.trip.id)
        await db.commit()


async def _live_balances(
    db: AsyncSession, trip_id: uuid.UUID, *, fresh: bool = False
) -> dict[uuid.UUID, int]:
    """Balance per member in the trip currency from live rows only (deleted expenses and
    settlements do not count); a former member who still appears in a live row is included."""
    options = {"populate_existing": fresh}
    expenses = await db.scalars(
        select(Expense)
        .where(Expense.trip_id == trip_id, Expense.deleted_at.is_(None))
        .execution_options(**options)
    )
    settlements = await db.scalars(
        select(Settlement)
        .where(Settlement.trip_id == trip_id, Settlement.deleted_at.is_(None))
        .execution_options(**options)
    )
    flows = [
        ExpenseFlow(
            e.paid_by_user_id, e.amount_trip_minor, {s.user_id: s.share_minor for s in e.shares}
        )
        for e in expenses
    ]
    paid = [Transfer(s.from_user_id, s.to_user_id, s.amount_minor) for s in settlements]
    return compute_balances(await _member_ids(db, trip_id), flows, paid)


async def get_balances(db: AsyncSession, trip: Trip) -> BalancesOut:
    """Balances per member in the trip currency plus greedy settle-up suggestions."""
    balances = await _live_balances(db, trip.id)
    return BalancesOut(
        currency=await trip_currency(db, trip),
        balances=[
            BalanceOut(user_id=u, balance_minor=b)
            for u, b in sorted(balances.items(), key=lambda p: str(p[0]))
        ],
        suggestions=[
            TransferOut(from_user_id=t.from_user, to_user_id=t.to_user, amount_minor=t.amount)
            for t in suggest_transfers(balances)
        ],
    )


async def _load_settlement(db: AsyncSession, trip_id: uuid.UUID, id: uuid.UUID) -> Settlement:
    row = await db.scalar(
        select(Settlement)
        .where(Settlement.id == id, Settlement.trip_id == trip_id, Settlement.deleted_at.is_(None))
        .execution_options(populate_existing=True)
    )
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Settlement not found")
    return row


async def list_settlements(db: AsyncSession, trip_id: uuid.UUID) -> list[SettlementOut]:
    rows = await db.scalars(
        select(Settlement)
        .where(Settlement.trip_id == trip_id, Settlement.deleted_at.is_(None))
        .order_by(Settlement.settled_on, Settlement.created_at, Settlement.id)
    )
    return [SettlementOut.model_validate(r) for r in rows]


async def create_settlement(
    db: AsyncSession, access: TripAccess, body: SettlementCreate
) -> SettlementOut:
    trip = access.trip
    if body.from_user_id == body.to_user_id:
        raise invalid("a settlement needs two different members")
    await lock_trip(db, trip.id)
    members = await _member_ids(db, trip.id)
    if not {body.from_user_id, body.to_user_id} <= members:
        raise invalid("settlements can only name trip members")
    row = Settlement(
        trip_id=trip.id,
        from_user_id=body.from_user_id,
        to_user_id=body.to_user_id,
        amount_minor=body.amount_minor,
        currency=await trip_currency(db, trip),
        settled_on=body.settled_on,
    )
    if body.id is not None:
        row.id = body.id
    db.add(row)
    try:
        await db.commit()
    except IntegrityError as error:
        await db.rollback()
        if "pk_settlements" in str(error.orig):
            raise HTTPException(
                status.HTTP_409_CONFLICT, "A settlement with this id exists"
            ) from None
        raise invalid("The settlement members are invalid") from None
    return SettlementOut.model_validate(await _load_settlement(db, trip.id, row.id))


async def delete_settlement(db: AsyncSession, access: TripAccess, id: uuid.UUID) -> None:
    """Soft delete; deleting an already deleted settlement is a no-op."""
    row = await db.scalar(
        select(Settlement)
        .where(Settlement.id == id, Settlement.trip_id == access.trip.id)
        .with_for_update()
    )
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Settlement not found")
    if row.deleted_at is None:
        row.deleted_at = func.now()
        await _check_former_members_settled(db, access.trip.id)
        await db.commit()


async def _check_former_members_settled(
    db: AsyncSession, trip_id: uuid.UUID, *, rollback: bool = True
) -> None:
    """Raises 409 `former_member_entry` when the change just flushed left someone who is no longer
    a member with a balance: their rows may only change in ways that keep them at zero, so the
    other members' balances never shift. Rolls the transaction back on a raise unless the caller
    owns it (`rollback=False`, flush-only restore)."""
    await db.flush()
    members = await _member_ids(db, trip_id)
    balances = await _live_balances(db, trip_id, fresh=True)
    if any(balance != 0 for user, balance in balances.items() if user not in members):
        if rollback:
            await db.rollback()
        raise _FormerMemberEntry()


async def member_has_open_balance(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    """True when the member's balance in the trip is not zero. Counted from live rows only:
    settled members and members whose only rows were deleted may leave. Balances are whole minor
    units of the trip currency (shares are already rounded), so zero is exact."""
    return (await _live_balances(db, trip_id)).get(user_id, 0) != 0


async def restore_expense(db: AsyncSession, access: TripAccess, expense_id: uuid.UUID) -> None:
    """Brings a soft-deleted expense back (flush only, the caller commits). A link to a booking
    or a day that is deleted now is cleared; 409 `booking_expense_exists` when another live
    expense took the booking meanwhile. A live expense is left alone."""
    await lock_trip(db, access.trip.id)
    expense = await db.scalar(
        select(Expense)
        .where(Expense.id == expense_id, Expense.trip_id == access.trip.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if expense is None:
        raise _not_found()
    if expense.deleted_at is None:
        return
    if expense.booking_id is not None:
        booking_live = await db.scalar(
            select(Booking.id).where(Booking.id == expense.booking_id, Booking.deleted_at.is_(None))
        )
        if booking_live is None:
            expense.booking_id = None
        else:
            await _check_booking_free(db, expense.booking_id, except_expense=expense.id)
    if expense.day_id is not None:
        day_live = await db.scalar(
            select(Day.id).where(Day.id == expense.day_id, Day.deleted_at.is_(None))
        )
        if day_live is None:
            expense.day_id = None
    expense.deleted_at = None
    await db.flush()
    await _check_former_members_settled(db, access.trip.id, rollback=False)
