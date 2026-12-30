"""Budget read tool: totals, balances and the daily budget of the current trip.

A thin adapter over `budget.service`. Amounts are minor units of the trip currency
(`trips.currency`); the tool never returns another trip's data and writes nothing.
"""

import uuid
from collections import defaultdict
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from sqlalchemy import select

from rumbo.assistant.tools.base import Output, Tool, ToolContext
from rumbo.assistant.tools.read import NoArgs
from rumbo.auth.models import User
from rumbo.bookings.models import Booking
from rumbo.budget import service as budget_service
from rumbo.budget.fx import FxError, convert
from rumbo.trips import absences
from rumbo.trips.models import Day, TripMember

RECENT_EXPENSES = 10
MAX_NIGHTS = 366
SPREAD_TYPES = ("accommodation", "campsite")


def _zone(booking: Booking) -> Any:
    if booking.timezone:
        try:
            return ZoneInfo(booking.timezone)
        except ZoneInfoNotFoundError, ValueError:
            return UTC
    return UTC


def _booking_nights(booking: Booking | None) -> int:
    """Nights of an accommodation/campsite booking: its local start date up to, not including,
    its local end date (booking zone, UTC when unknown), at most 366. Fewer than two -> 0
    (nothing to spread). Mirrors the frontend `bookingNights`."""
    if booking is None or booking.type not in SPREAD_TYPES:
        return 0
    if booking.starts_at is None or booking.ends_at is None:
        return 0
    zone = _zone(booking)
    nights = (
        booking.ends_at.astimezone(zone).date() - booking.starts_at.astimezone(zone).date()
    ).days
    return min(nights, MAX_NIGHTS) if nights >= 2 else 0


def _split_minor(amount: int, parts: int) -> list[int]:
    base = int(amount / parts)  # truncates toward zero like the frontend
    return [amount - base * (parts - 1) if i == 0 else base for i in range(parts)]


async def member_names(ctx: ToolContext) -> dict[uuid.UUID, str]:
    rows = await ctx.db.execute(
        select(User.id, User.display_name)
        .join(TripMember, TripMember.user_id == User.id)
        .where(TripMember.trip_id == ctx.trip.id)
    )
    return {uid: name or "Member" for uid, name in rows}


async def _daily_group(ctx: ToolContext, expenses: Any, names: dict[uuid.UUID, str]) -> list[Any]:
    """Per day with expenses: group spend vs the per-person daily budget x that day's
    participants (members minus the day's absences). Empty without a budget in the trip
    currency (nothing comparable)."""
    trip = ctx.trip
    if trip.daily_budget_minor is None:
        return []
    per_person = trip.daily_budget_minor
    approximate = False
    rate_date: date | None = None
    if trip.daily_budget_currency and trip.daily_budget_currency != trip.currency:
        # Another currency: the ECB rate (stored, same as the app); no rate, nothing comparable.
        try:
            conversion = await convert(
                ctx.db,
                per_person,
                trip.daily_budget_currency,
                trip.currency,
                datetime.now(UTC).date(),
            )
        except FxError:
            return []
        per_person, approximate, rate_date = conversion.amount_minor, True, conversion.rate_date
    spent: dict[uuid.UUID, int] = defaultdict(int)
    booking_ids = {e.booking_id for e in expenses if e.booking_id is not None}
    bookings: dict[uuid.UUID, Booking] = {}
    if booking_ids:
        found = await ctx.db.scalars(
            select(Booking).where(
                Booking.id.in_(booking_ids),
                Booking.trip_id == trip.id,
                Booking.deleted_at.is_(None),
            )
        )
        bookings = {b.id: b for b in found}
    # Day dates are start_date + position; without a start date nothing can be spread.
    day_by_date: dict[Any, uuid.UUID] = {}
    if trip.start_date is not None:
        day_rows = await ctx.db.execute(
            select(Day.id, Day.position).where(Day.trip_id == trip.id, Day.deleted_at.is_(None))
        )
        day_by_date = {trip.start_date + timedelta(days=pos): did for did, pos in day_rows}
    for e in expenses:
        booking = bookings.get(e.booking_id) if e.booking_id else None
        nights = _booking_nights(booking)
        if nights and booking and booking.starts_at and trip.start_date is not None:
            first = booking.starts_at.astimezone(_zone(booking)).date()
            for i, part in enumerate(_split_minor(e.amount_trip_minor, nights)):
                night_day = day_by_date.get(first + timedelta(days=i))
                if night_day is not None:  # nights outside the trip's days have no daily budget
                    spent[night_day] += part
        elif trip.start_date is not None:
            # Counted whole on its date (like the app); a date off the trip's days is not counted.
            whole_day = day_by_date.get(e.spent_on)
            if whole_day is not None:
                spent[whole_day] += e.amount_trip_minor
        elif e.day_id is not None:
            spent[e.day_id] += e.amount_trip_minor
    if not spent:
        return []
    absent = await absences.absent_names_by_day(ctx.db, trip.id, list(spent))
    rows = await ctx.db.execute(
        select(Day.id, Day.position).where(
            Day.id.in_(list(spent)), Day.trip_id == trip.id, Day.deleted_at.is_(None)
        )
    )
    positions = dict(rows.all())  # days that don't resolve (deleted) are left out
    out = []
    for day_id in sorted(positions, key=lambda d: positions[d]):
        participants = max(len(names) - len(absent.get(day_id, [])), 0)
        budget = per_person * participants
        out.append(
            {
                "day_id": day_id,
                "day_number": positions[day_id] + 1,
                "spent_minor": spent[day_id],
                "participants": participants,
                "budget_minor": budget,
                "over_budget": spent[day_id] > budget,
                **(
                    {
                        "budget_approximate": True,
                        "budget_rate_date": rate_date.isoformat() if rate_date else None,
                    }
                    if approximate
                    else {}
                ),
            }
        )
    return out


async def get_budget_summary(ctx: ToolContext, args: NoArgs) -> Output:
    trip = ctx.trip
    expenses = await budget_service.list_expenses(ctx.db, trip.id, None, None)
    balances = await budget_service.get_balances(ctx.db, trip)
    names = await member_names(ctx)
    by_category: dict[str, int] = defaultdict(int)
    for e in expenses:
        by_category[e.category] += e.amount_trip_minor
    daily = None
    if trip.daily_budget_minor is not None:
        daily = {
            "amount_minor": trip.daily_budget_minor,
            "currency": trip.daily_budget_currency,
            "per": "person",
        }
    recent: list[dict[str, Any]] = [
        {
            "category": e.category,
            "amount_minor": e.amount_minor,
            "currency": e.currency,
            "amount_trip_minor": e.amount_trip_minor,
            "spent_on": e.spent_on.isoformat(),
            "paid_by_user_id": e.paid_by_user_id,
            "note": e.note,
        }
        for e in expenses[-RECENT_EXPENSES:]
    ]
    return Output(
        {
            "currency": balances.currency,
            "total_minor": sum(e.amount_trip_minor for e in expenses),
            "expense_count": len(expenses),
            "by_category_minor": dict(by_category),
            "daily_budget": daily,
            "daily_group": await _daily_group(ctx, expenses, names),
            "members": [{"user_id": u, "name": n} for u, n in names.items()],
            "balances": [
                {"user_id": b.user_id, "balance_minor": b.balance_minor} for b in balances.balances
            ],
            "settle_up": [
                {"from": t.from_user_id, "to": t.to_user_id, "amount_minor": t.amount_minor}
                for t in balances.suggestions
            ],
            "recent_expenses": recent,
            "note": "Balances: positive means the member is owed money, negative means they owe.",
        }
    )


BUDGET_TOOLS = [
    Tool(
        "get_budget_summary",
        "The trip's budget: total spent and spend per category in the trip currency, the daily "
        "budget (per person) with each day's group spend against budget x that day's "
        "participants, who owes whom (balances and settle-up suggestions) and the latest expenses. "
        "Amounts are in minor units (cents). When a day has budget_approximate true, its "
        "budget_minor "
        "is the daily budget converted to the trip currency at an approximate ECB rate (of "
        "budget_rate_date) while daily_budget.amount_minor stays in the budget's own currency: "
        "word "
        "the limit as approximate and never mix the two currencies. "
        "Also gives member user_ids for propose_expense.",
        NoArgs,
        get_budget_summary,
        "viewer",
    )
]
