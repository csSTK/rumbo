"""A member with a zero balance may leave or be removed; the budget keeps their name and rows.

Access ends at once (members, sync, trip), the balances of the others do not change, an open
balance still gets the 409 and rejoining by invite reactivates the person.
"""

from tests.helpers.budget import _body, _setup


async def _split(actor, t, payer, amount, users):  # type: ignore[no-untyped-def]
    r = await actor.post(
        f"/api/trips/{t}/expenses",
        _body(
            payer,
            amount_minor=amount,
            split_method="equal",
            shares=[{"user_id": u} for u in users],
        ),
    )
    assert r.status_code == 201, r.text
    return r.json()


async def _settle(actor, t, from_id, to_id, amount):  # type: ignore[no-untyped-def]
    r = await actor.post(
        f"/api/trips/{t}/settlements",
        {
            "from_user_id": from_id,
            "to_user_id": to_id,
            "amount_minor": amount,
            "settled_on": "2027-05-02",
        },
    )
    assert r.status_code == 201, r.text
    return r.json()


async def _balances(actor, t):  # type: ignore[no-untyped-def]
    body = (await actor.get(f"/api/trips/{t}/balances")).json()
    return {x["user_id"]: x["balance_minor"] for x in body["balances"]}


async def test_settled_member_can_leave_and_loses_access_at_once(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, c, _, ids, t = await _setup(make_actor, db_session)
    await _split(a, t, ids["a"], 1000, [ids["a"], ids["b"]])
    await _settle(b, t, ids["b"], ids["a"], 500)
    before = await _balances(a, t)

    r = await b.delete(f"/api/trips/{t}/members/{ids['b']}")
    assert r.status_code == 204, r.text

    assert (await b.get(f"/api/trips/{t}")).status_code == 404
    assert (await b.get(f"/api/trips/{t}/members")).status_code == 404
    assert (await b.get(f"/api/trips/{t}/balances")).status_code == 404
    pulled = (await b.get("/api/sync")).json()
    assert pulled["memberships"] == [] and pulled["trips"] == [] and pulled["expenses"] == []
    members = {m["user_id"] for m in (await a.get(f"/api/trips/{t}/members")).json()}
    assert members == {ids["a"], ids["c"]}
    after = await _balances(a, t)
    assert after[ids["a"]] == before[ids["a"]] == 0 and sum(after.values()) == 0


async def test_owner_can_remove_a_settled_member_and_the_name_stays(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, c, _, ids, t = await _setup(make_actor, db_session)
    expense = await _split(a, t, ids["a"], 1000, [ids["a"], ids["b"]])
    await _settle(b, t, ids["b"], ids["a"], 500)

    assert (await a.delete(f"/api/trips/{t}/members/{ids['b']}")).status_code == 204

    # Past rows keep naming the former member; the name comes from the former-members list.
    listed = (await c.get(f"/api/trips/{t}/expenses")).json()
    assert [e["id"] for e in listed] == [expense["id"]]
    assert {s["user_id"] for s in listed[0]["shares"]} == {ids["a"], ids["b"]}
    assert len((await a.get(f"/api/trips/{t}/settlements")).json()) == 1
    former = (await c.get(f"/api/trips/{t}/former-members")).json()
    assert former == [{"user_id": ids["b"], "name": "b"}]
    assert (await b.get(f"/api/trips/{t}/former-members")).status_code == 404
    by = await _balances(a, t)
    assert by[ids["b"]] == 0 and by[ids["a"]] == 0 and sum(by.values()) == 0


async def test_member_with_only_deleted_entries_can_leave(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, _, _, ids, t = await _setup(make_actor, db_session)
    expense = await _split(a, t, ids["a"], 1000, [ids["a"], ids["b"]])
    settlement = await _settle(b, t, ids["b"], ids["a"], 100)
    assert (await a.delete(f"/api/trips/{t}/expenses/{expense['id']}")).status_code == 204
    assert (await a.delete(f"/api/trips/{t}/settlements/{settlement['id']}")).status_code == 204

    assert (await b.delete(f"/api/trips/{t}/members/{ids['b']}")).status_code == 204
    assert (await b.get(f"/api/trips/{t}")).status_code == 404


async def test_viewer_whose_only_expense_was_deleted_can_leave(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, c, _, ids, t = await _setup(make_actor, db_session)
    expense = await _split(a, t, ids["a"], 900, [ids["a"], ids["b"], ids["c"]])
    assert (await a.delete(f"/api/trips/{t}/expenses/{expense['id']}")).status_code == 204
    assert (await c.delete(f"/api/trips/{t}/members/{ids['c']}")).status_code == 204


async def test_member_with_an_open_balance_still_gets_the_409(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, _, _, ids, t = await _setup(make_actor, db_session)
    await _split(a, t, ids["a"], 1000, [ids["a"], ids["b"]])
    await _settle(b, t, ids["b"], ids["a"], 200)  # 300 still open
    for actor in (a, b):
        r = await actor.delete(f"/api/trips/{t}/members/{ids['b']}")
        assert r.status_code == 409 and r.json()["code"] == "member_has_budget_entries"
    assert ids["b"] in await _balances(a, t)
    # Settling the rest lifts the block.
    await _settle(b, t, ids["b"], ids["a"], 300)
    assert (await b.delete(f"/api/trips/{t}/members/{ids['b']}")).status_code == 204


async def test_other_balances_do_not_change_when_a_settled_member_leaves(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, _, _, ids, t = await _setup(make_actor, db_session)
    await _split(a, t, ids["a"], 900, [ids["a"], ids["b"], ids["c"]])
    await _settle(b, t, ids["b"], ids["a"], 300)
    before = await _balances(a, t)
    assert before[ids["b"]] == 0
    assert (await a.delete(f"/api/trips/{t}/members/{ids['b']}")).status_code == 204
    after = await _balances(a, t)
    assert {k: v for k, v in after.items() if k != ids["b"]} == {
        k: v for k, v in before.items() if k != ids["b"]
    }
    assert sum(after.values()) == 0


async def test_former_member_can_rejoin_by_invite(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, _, _, ids, t = await _setup(make_actor, db_session)
    await _split(a, t, ids["a"], 1000, [ids["a"], ids["b"]])
    await _settle(b, t, ids["b"], ids["a"], 500)
    assert (await b.delete(f"/api/trips/{t}/members/{ids['b']}")).status_code == 204
    assert (await a.invite(t, "b@example.com", "editor")).status_code == 201

    assert (await b.get(f"/api/trips/{t}")).status_code == 200
    members = {m["user_id"] for m in (await a.get(f"/api/trips/{t}/members")).json()}
    assert ids["b"] in members
    assert (await a.get(f"/api/trips/{t}/former-members")).json() == []
    assert len((await b.get(f"/api/trips/{t}/expenses")).json()) == 1
    assert (await _balances(a, t))[ids["b"]] == 0


async def _former_with_old_rows(make_actor, db_session):  # type: ignore[no-untyped-def]
    """b paid 1000 split with a, a paid it back by a settlement of 500, then b left."""
    a, b, c, _, ids, t = await _setup(make_actor, db_session)
    expense = await _split(b, t, ids["b"], 1000, [ids["a"], ids["b"]])
    settlement = await _settle(a, t, ids["a"], ids["b"], 500)
    assert (await b.delete(f"/api/trips/{t}/members/{ids['b']}")).status_code == 204
    return a, c, ids, t, expense, settlement


async def test_financial_edit_of_a_former_members_expense_is_refused(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, ids, t, expense, _ = await _former_with_old_rows(make_actor, db_session)
    before = await _balances(a, t)
    for change in ({"amount_minor": 1200}, {"paid_by_user_id": ids["a"]}):
        r = await a.patch(f"/api/trips/{t}/expenses/{expense['id']}", change)
        assert r.status_code == 409, r.text
        assert r.json()["code"] == "former_member_entry"
    assert await _balances(a, t) == before
    # Note and category edits pass.
    r = await a.patch(f"/api/trips/{t}/expenses/{expense['id']}", {"note": "lunch"})
    assert r.status_code == 200, r.text
    assert await _balances(a, t) == before
    # Resending the same amount changes nothing and passes.
    r = await a.patch(f"/api/trips/{t}/expenses/{expense['id']}", {"amount_minor": 1000})
    assert r.status_code == 200, r.text


async def test_deleting_a_former_members_expense_or_settlement_is_refused(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, ids, t, expense, settlement = await _former_with_old_rows(make_actor, db_session)
    before = await _balances(a, t)
    r = await a.delete(f"/api/trips/{t}/expenses/{expense['id']}")
    assert r.status_code == 409 and r.json()["code"] == "former_member_entry"
    r = await a.delete(f"/api/trips/{t}/settlements/{settlement['id']}")
    assert r.status_code == 409 and r.json()["code"] == "former_member_entry"
    assert await _balances(a, t) == before
    assert len((await a.get(f"/api/trips/{t}/expenses")).json()) == 1


async def test_settlement_and_expense_without_a_former_member_still_delete(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, ids, t, _, _ = await _former_with_old_rows(make_actor, db_session)
    other = await _split(a, t, ids["a"], 600, [ids["a"], ids["c"]])
    assert (await a.delete(f"/api/trips/{t}/expenses/{other['id']}")).status_code == 204
