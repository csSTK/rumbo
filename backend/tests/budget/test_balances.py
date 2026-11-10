import random
import uuid

from rumbo.budget.balances import ExpenseFlow, Transfer, compute_balances, suggest_transfers


def u() -> uuid.UUID:
    return uuid.uuid4()


def test_payer_is_owed_and_share_holders_owe() -> None:
    a, b, c = u(), u(), u()
    flows = [ExpenseFlow(payer=a, total=900, shares={a: 300, b: 300, c: 300})]
    assert compute_balances([a, b, c], flows, []) == {a: 600, b: -300, c: -300}


def test_expense_without_shares_changes_nothing() -> None:
    a, b = u(), u()
    assert compute_balances([a, b], [ExpenseFlow(a, 500, {})], []) == {a: 0, b: 0}


def test_settlement_moves_balance_from_payer_to_receiver() -> None:
    a, b = u(), u()
    flows = [ExpenseFlow(a, 1000, {a: 500, b: 500})]
    settled = compute_balances([a, b], flows, [Transfer(b, a, 500)])
    assert settled == {a: 0, b: 0}


def test_former_member_with_activity_is_included_and_total_is_zero() -> None:
    a, b, gone = u(), u(), u()
    flows = [ExpenseFlow(gone, 600, {a: 300, b: 300})]
    balances = compute_balances([a, b], flows, [])
    assert balances == {a: -300, b: -300, gone: 600}
    assert sum(balances.values()) == 0


def test_suggestions_two_people() -> None:
    a, b = u(), u()
    assert suggest_transfers({a: 500, b: -500}) == [Transfer(b, a, 500)]


def test_suggestions_empty_when_settled() -> None:
    a, b = u(), u()
    assert suggest_transfers({a: 0, b: 0}) == []


def test_suggestions_minimal_known_case() -> None:
    a, b, c, d = u(), u(), u(), u()
    # one creditor, three debtors -> 3 transfers; two and two -> at most 3
    got = suggest_transfers({a: 600, b: -100, c: -200, d: -300})
    assert len(got) == 3
    assert {t.to_user for t in got} == {a}


def test_suggestions_exact_match_pairs_in_fewest_transfers() -> None:
    a, b, c, d = u(), u(), u(), u()
    got = suggest_transfers({a: 300, b: 700, c: -300, d: -700})
    assert len(got) == 2


def test_suggestions_are_deterministic() -> None:
    ids = sorted(u() for _ in range(5))
    bal = dict(zip(ids, [400, 100, -200, -100, -200], strict=True))
    shuffled = dict(random.sample(list(bal.items()), 5))
    assert suggest_transfers(bal) == suggest_transfers(shuffled)


def test_random_suggestions_settle_everyone_with_at_most_n_minus_1() -> None:
    rng = random.Random(7)  # noqa: S311
    for _ in range(200):
        n = rng.randint(2, 8)
        users = [u() for _ in range(n)]
        flows = [
            ExpenseFlow(
                payer=rng.choice(users),
                total=(t := rng.randint(1, 10_000)),
                shares=_split(rng, users, t),
            )
            for _ in range(rng.randint(1, 10))
        ]
        balances = compute_balances(users, flows, [])
        assert sum(balances.values()) == 0
        transfers = suggest_transfers(balances)
        assert len(transfers) <= n - 1
        after = compute_balances(users, [], transfers)
        for user in users:
            assert balances[user] + after[user] == 0


def _split(rng: random.Random, users: list[uuid.UUID], total: int) -> dict[uuid.UUID, int]:
    chosen = rng.sample(users, rng.randint(1, len(users)))
    shares = dict.fromkeys(chosen, total // len(chosen))
    shares[chosen[0]] += total - sum(shares.values())
    return shares
