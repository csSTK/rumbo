"""Budget read tool: totals, balances and the daily budget of the current trip.

A thin adapter over `budget.service`. Amounts are minor units of the trip currency
(`trips.currency`); the tool never returns another trip's data and writes nothing.
"""

import uuid
from collections import defaultdict
from typing import Any

from sqlalchemy import select

from rumbo.assistant.tools.base import Output, Tool, ToolContext
from rumbo.assistant.tools.read import NoArgs
from rumbo.auth.models import User
from rumbo.budget import service as budget_service
from rumbo.trips import absences
from rumbo.trips.models import Day, TripMember

RECENT_EXPENSES = 10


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
    if trip.daily_budget_minor is None or trip.daily_budget_currency != trip.currency:
        return []
    spent: dict[uuid.UUID, int] = defaultdict(int)
    for e in expenses:
        if e.day_id is not None:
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
        budget = trip.daily_budget_minor * participants
        out.append(
            {
                "day_id": day_id,
                "day_number": positions[day_id] + 1,
                "spent_minor": spent[day_id],
                "participants": participants,
                "budget_minor": budget,
                "over_budget": spent[day_id] > budget,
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
        "Amounts are in minor units (cents). Also gives member user_ids for propose_expense.",
        NoArgs,
        get_budget_summary,
        "viewer",
    )
]
