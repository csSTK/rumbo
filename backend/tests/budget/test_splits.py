import random
import uuid

import pytest

from rumbo.budget.splits import SplitError, allocate, split_equal, split_exact, split_shares

RUNS = 2000


def _ids(n: int, rng: random.Random) -> list[uuid.UUID]:
    return [uuid.UUID(int=rng.getrandbits(128)) for _ in range(n)]


def test_equal_sums_to_total_for_random_inputs() -> None:
    rng = random.Random(1)  # noqa: S311
    for _ in range(RUNS):
        users = _ids(rng.randint(1, 9), rng)
        payer = rng.choice(users) if rng.random() < 0.6 else uuid.UUID(int=rng.getrandbits(128))
        total = rng.randint(0, 5_000_000)
        shares = split_equal(total, users, payer)
        assert sum(shares.values()) == total
        assert set(shares) == set(users)
        assert all(s >= 0 for s in shares.values())
        base = total // len(users)
        assert all(base <= s < base + len(users) for s in shares.values())


def test_equal_remainder_goes_to_payer_when_participant() -> None:
    a, b, c = (uuid.UUID(int=i) for i in (1, 2, 3))
    assert split_equal(100, [a, b, c], b) == {a: 33, b: 34, c: 33}
    assert split_equal(100, [a, b, c], c) == {a: 33, b: 33, c: 34}


def test_equal_remainder_goes_to_smallest_id_when_payer_not_participant() -> None:
    a, b, c, payer = (uuid.UUID(int=i) for i in (1, 2, 3, 99))
    assert split_equal(101, [c, b, a], payer) == {a: 35, b: 33, c: 33}
    assert split_equal(101, [a, b, c], payer) == split_equal(101, [c, a, b], payer)


def test_equal_rejects_empty_and_duplicates() -> None:
    a = uuid.uuid4()
    with pytest.raises(SplitError):
        split_equal(100, [], a)
    with pytest.raises(SplitError):
        split_equal(100, [a, a], a)


def test_shares_sum_to_total_for_random_inputs() -> None:
    rng = random.Random(2)  # noqa: S311
    for _ in range(RUNS):
        users = _ids(rng.randint(1, 8), rng)
        weights = {u: rng.randint(1, 20) for u in users}
        payer = rng.choice(users) if rng.random() < 0.6 else uuid.UUID(int=rng.getrandbits(128))
        total = rng.randint(0, 5_000_000)
        shares = split_shares(total, weights, payer)
        assert sum(shares.values()) == total
        assert set(shares) == set(users)
        assert all(s >= 0 for s in shares.values())


def test_shares_are_proportional_to_weights() -> None:
    a, b = uuid.UUID(int=1), uuid.UUID(int=2)
    assert split_shares(300, {a: 2, b: 1}, a) == {a: 200, b: 100}
    assert split_shares(100, {a: 2, b: 1}, b) == {a: 66, b: 34}


def test_shares_reject_zero_weight() -> None:
    a = uuid.uuid4()
    with pytest.raises(SplitError):
        split_shares(100, {a: 0}, a)


def test_exact_same_currency_returns_the_given_amounts() -> None:
    rng = random.Random(3)  # noqa: S311
    for _ in range(RUNS):
        users = _ids(rng.randint(1, 8), rng)
        total = rng.randint(0, 5_000_000)
        cuts = sorted(rng.randint(0, total) for _ in users[1:])
        parts = [b - a for a, b in zip([0, *cuts], [*cuts, total], strict=True)]
        amounts = dict(zip(users, parts, strict=True))
        assert split_exact(total, amounts, users[0]) == amounts


def test_exact_converted_sums_to_converted_total() -> None:
    rng = random.Random(4)  # noqa: S311
    for _ in range(RUNS):
        users = _ids(rng.randint(1, 8), rng)
        original = rng.randint(1, 5_000_000)
        cuts = sorted(rng.randint(0, original) for _ in users[1:])
        parts = [b - a for a, b in zip([0, *cuts], [*cuts, original], strict=True)]
        amounts = dict(zip(users, parts, strict=True))
        converted = round(original * rng.uniform(0.2, 5))
        payer = rng.choice(users)
        shares = split_exact(converted, amounts, payer, amounts_total=original)
        assert sum(shares.values()) == converted
        assert all(s >= 0 for s in shares.values())


def test_exact_rejects_amounts_off_the_total() -> None:
    a, b = uuid.uuid4(), uuid.uuid4()
    with pytest.raises(SplitError):
        split_exact(100, {a: 60, b: 30}, a)
    with pytest.raises(SplitError):
        split_exact(100, {a: 60, b: 50}, a)
    with pytest.raises(SplitError):
        split_exact(150, {a: 60, b: 30}, a, amounts_total=100)


def test_allocate_zero_total_and_invalid_input() -> None:
    a = uuid.uuid4()
    assert allocate(0, {a: 0}, a) == {a: 0}
    with pytest.raises(SplitError):
        allocate(10, {a: 0}, a)
    with pytest.raises(SplitError):
        allocate(-1, {a: 1}, a)
