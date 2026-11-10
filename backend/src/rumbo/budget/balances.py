"""Pure balance and settle-up functions, all in minor units of the trip currency.

Balance of a member = what they paid for the group (their expenses' totals, only for expenses
that have shares) - what they owe (their shares) + settlements they paid - settlements they
received. Positive: the group owes them; negative: they owe the group. Every expense with shares
adds up to zero (shares sum to the total) and every settlement moves the same amount between two
members, so all balances sum to zero.

`suggest_transfers` is greedy: repeatedly the biggest debtor pays the biggest creditor as much as
possible. That settles everyone in at most n-1 transfers; ties are broken by user id, so the
result does not depend on input order.
"""

import uuid
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, field


@dataclass(frozen=True)
class ExpenseFlow:
    payer: uuid.UUID
    total: int
    shares: Mapping[uuid.UUID, int] = field(default_factory=dict)


@dataclass(frozen=True)
class Transfer:
    from_user: uuid.UUID
    to_user: uuid.UUID
    amount: int


def compute_balances(
    members: Iterable[uuid.UUID],
    expenses: Iterable[ExpenseFlow],
    settlements: Iterable[Transfer],
) -> dict[uuid.UUID, int]:
    """Balance per member; a user who appears only in a row (a removed member) is included."""
    balances: dict[uuid.UUID, int] = dict.fromkeys(members, 0)
    for expense in expenses:
        if not expense.shares:  # not split: a personal expense, nobody owes anything
            continue
        balances[expense.payer] = balances.get(expense.payer, 0) + expense.total
        for user, share in expense.shares.items():
            balances[user] = balances.get(user, 0) - share
    for s in settlements:
        balances[s.from_user] = balances.get(s.from_user, 0) + s.amount
        balances[s.to_user] = balances.get(s.to_user, 0) - s.amount
    return balances


def suggest_transfers(balances: Mapping[uuid.UUID, int]) -> list[Transfer]:
    creditors = sorted(
        ((u, b) for u, b in balances.items() if b > 0), key=lambda p: (-p[1], str(p[0]))
    )
    debtors = sorted(
        ((u, -b) for u, b in balances.items() if b < 0), key=lambda p: (-p[1], str(p[0]))
    )
    transfers: list[Transfer] = []
    while creditors and debtors:
        creditor, owed = creditors[0]
        debtor, owes = debtors[0]
        amount = min(owed, owes)
        transfers.append(Transfer(debtor, creditor, amount))
        creditors[0] = (creditor, owed - amount)
        debtors[0] = (debtor, owes - amount)
        creditors = sorted((p for p in creditors if p[1] > 0), key=lambda p: (-p[1], str(p[0])))
        debtors = sorted((p for p in debtors if p[1] > 0), key=lambda p: (-p[1], str(p[0])))
    return transfers
