"""Order of the member-removal checks: the last-owner 409 comes before the budget-entries 409.

A sole owner who has expenses (paid, or holding a share) must get the last-owner conflict, not
`member_has_budget_entries`, because the owner rule is checked first in `trips.service`.
"""

from tests.helpers.budget import _body, _setup


async def test_sole_owner_with_expenses_gets_last_owner_409(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    r = await a.post(
        f"/api/trips/{t}/expenses",
        _body(
            ids["a"],
            amount_minor=900,
            split_method="equal",
            shares=[{"user_id": ids["a"]}, {"user_id": ids["b"]}],
        ),
    )
    assert r.status_code == 201, r.text

    # The owner holds a paid expense and a share; removing or leaving is still the owner rule.
    r = await a.delete(f"/api/trips/{t}/members/{ids['a']}")
    assert r.status_code == 409, r.text
    assert r.json()["message"] == "A trip needs at least one owner"
    assert r.json().get("code") != "member_has_budget_entries"

    # The owner stays a member with all of their budget rows.
    members = (await a.get(f"/api/trips/{t}/members")).json()
    assert ids["a"] in {m["user_id"] for m in members}
    assert len((await a.get(f"/api/trips/{t}/expenses")).json()) == 1


async def test_second_owner_with_expenses_gets_budget_409(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, _, _, ids, t = await _setup(make_actor, db_session)
    r = await a.patch(f"/api/trips/{t}/members/{ids['b']}", {"role": "owner"})
    assert r.status_code == 200, r.text
    r = await a.post(
        f"/api/trips/{t}/expenses",
        _body(
            ids["a"],
            amount_minor=900,
            split_method="equal",
            shares=[{"user_id": ids["a"]}, {"user_id": ids["b"]}],
        ),
    )
    assert r.status_code == 201, r.text

    # Two owners: the last-owner rule does not apply, so the budget rows block the removal.
    r = await a.delete(f"/api/trips/{t}/members/{ids['b']}")
    assert r.status_code == 409, r.text
    assert r.json()["code"] == "member_has_budget_entries"
