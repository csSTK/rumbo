"""Pure split functions: how an expense total is divided among members.

All amounts are integers in minor units and every function returns shares that sum to exactly
`total`. The rule is the same everywhere (`allocate`): each participant gets
`floor(total * weight / sum(weights))`, and the leftover cents (fewer than one per participant)
go to the payer when the payer is a participant. When the payer is not a participant (paid for
the others), the leftover goes to the participant with the smallest id, so the result is
deterministic and independent of input order.

- equal: every participant has weight 1.
- shares: weights given by the user (e.g. 2 adults : 1 child).
- exact: the given amounts must sum to the expense total, else `SplitError`. When the total was
  converted to the trip currency, the amounts (in the original currency) are used as weights, so
  they are converted with the same rate and the rounding leftover goes to the payer.
"""

import uuid
from collections.abc import Mapping


class SplitError(ValueError):
    """The input cannot be split (no participants, bad weights, exact amounts off the total)."""


def allocate(
    total: int, weights: Mapping[uuid.UUID, int], payer: uuid.UUID
) -> dict[uuid.UUID, int]:
    if total < 0:
        raise SplitError("total must not be negative")
    if not weights:
        raise SplitError("at least one participant is needed")
    if any(w < 0 for w in weights.values()):
        raise SplitError("weights must not be negative")
    weight_sum = sum(weights.values())
    if total == 0:
        return dict.fromkeys(weights, 0)
    if weight_sum == 0:
        raise SplitError("weights must not all be zero")
    shares = {user: total * w // weight_sum for user, w in weights.items()}
    leftover = total - sum(shares.values())
    if leftover:
        receiver = payer if payer in shares else min(shares, key=str)
        shares[receiver] += leftover
    return shares


def split_equal(
    total: int, participants: list[uuid.UUID], payer: uuid.UUID
) -> dict[uuid.UUID, int]:
    if len(set(participants)) != len(participants):
        raise SplitError("participants must be distinct")
    return allocate(total, dict.fromkeys(participants, 1), payer)


def split_shares(
    total: int, weights: Mapping[uuid.UUID, int], payer: uuid.UUID
) -> dict[uuid.UUID, int]:
    if any(w < 1 for w in weights.values()):
        raise SplitError("share weights must be at least 1")
    return allocate(total, weights, payer)


def split_exact(
    total: int,
    amounts: Mapping[uuid.UUID, int],
    payer: uuid.UUID,
    *,
    amounts_total: int | None = None,
) -> dict[uuid.UUID, int]:
    """`amounts` must sum to `amounts_total` (the expense in its original currency; defaults to
    `total`). `total` is the converted total the result sums to."""
    expected = total if amounts_total is None else amounts_total
    if sum(amounts.values()) != expected:
        raise SplitError(f"exact amounts must sum to {expected}")
    return allocate(total, amounts, payer)
