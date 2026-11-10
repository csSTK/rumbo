from tests.budget.test_expenses_api import _body, _setup


async def _expense(actor, t, paid_by, amount, users):  # type: ignore[no-untyped-def]
    r = await actor.post(
        f"/api/trips/{t}/expenses",
        _body(
            paid_by,
            amount_minor=amount,
            split_method="equal",
            shares=[{"user_id": x} for x in users],
        ),
    )
    assert r.status_code == 201, r.text


async def test_balances_net_to_zero_with_suggestions(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, c, d, ids, t = await _setup(make_actor, db_session)
    await _expense(a, t, ids["a"], 900, [ids["a"], ids["b"], ids["c"]])
    r = await c.get(f"/api/trips/{t}/balances")  # viewer may read
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["currency"] == "EUR"
    by = {x["user_id"]: x["balance_minor"] for x in body["balances"]}
    assert by == {ids["a"]: 600, ids["b"]: -300, ids["c"]: -300}
    assert sum(by.values()) == 0
    sugg = {(s["from_user_id"], s["to_user_id"], s["amount_minor"]) for s in body["suggestions"]}
    assert sugg == {(ids["b"], ids["a"], 300), (ids["c"], ids["a"], 300)}
    assert (await d.get(f"/api/trips/{t}/balances")).status_code == 404


async def test_settlement_updates_balances(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, c, _, ids, t = await _setup(make_actor, db_session)
    await _expense(a, t, ids["a"], 1000, [ids["a"], ids["b"]])
    r = await b.post(
        f"/api/trips/{t}/settlements",
        {
            "from_user_id": ids["b"],
            "to_user_id": ids["a"],
            "amount_minor": 500,
            "settled_on": "2027-05-02",
        },
    )
    assert r.status_code == 201, r.text
    s = r.json()
    assert s["currency"] == "EUR" and s["version"] == 1
    body = (await a.get(f"/api/trips/{t}/balances")).json()
    assert all(x["balance_minor"] == 0 for x in body["balances"])
    assert body["suggestions"] == []
    assert len((await c.get(f"/api/trips/{t}/settlements")).json()) == 1


async def test_settlement_validation_and_roles(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, c, _, ids, t = await _setup(make_actor, db_session)
    base = {
        "from_user_id": ids["b"],
        "to_user_id": ids["a"],
        "amount_minor": 5,
        "settled_on": "2027-05-02",
    }
    url = f"/api/trips/{t}/settlements"
    assert (await c.post(url, base)).status_code == 403
    assert (await a.post(url, {**base, "to_user_id": ids["b"]})).status_code == 422
    assert (await a.post(url, {**base, "amount_minor": 0})).status_code == 422
    outsider = "00000000-0000-0000-0000-000000000001"
    assert (await a.post(url, {**base, "to_user_id": outsider})).status_code == 422
    assert (await a.post(url, {**base, "currency": "USD"})).status_code == 422


async def test_delete_settlement_restores_balance(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, c, _, ids, t = await _setup(make_actor, db_session)
    await _expense(a, t, ids["a"], 1000, [ids["a"], ids["b"]])
    s = (
        await a.post(
            f"/api/trips/{t}/settlements",
            {
                "from_user_id": ids["b"],
                "to_user_id": ids["a"],
                "amount_minor": 500,
                "settled_on": "2027-05-02",
            },
        )
    ).json()
    assert (await c.delete(f"/api/trips/{t}/settlements/{s['id']}")).status_code == 403
    assert (await a.delete(f"/api/trips/{t}/settlements/{s['id']}")).status_code == 204
    assert (await a.delete(f"/api/trips/{t}/settlements/{s['id']}")).status_code == 204
    assert (await a.get(f"/api/trips/{t}/settlements")).json() == []
    by = {
        x["user_id"]: x["balance_minor"]
        for x in (await a.get(f"/api/trips/{t}/balances")).json()["balances"]
    }
    assert by[ids["a"]] == 500


async def test_deleted_expense_not_counted(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    await _expense(a, t, ids["a"], 1000, [ids["a"], ids["b"]])
    e = (await a.get(f"/api/trips/{t}/expenses")).json()[0]
    await a.delete(f"/api/trips/{t}/expenses/{e['id']}")
    body = (await a.get(f"/api/trips/{t}/balances")).json()
    assert all(x["balance_minor"] == 0 for x in body["balances"])


async def test_removed_member_without_budget_rows_is_not_listed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    await _expense(a, t, ids["a"], 900, [ids["a"], ids["b"]])
    r = await a.delete(f"/api/trips/{t}/members/{ids['c']}")
    assert r.status_code == 204, r.text
    body = (await a.get(f"/api/trips/{t}/balances")).json()
    by = {x["user_id"]: x["balance_minor"] for x in body["balances"]}
    assert ids["c"] not in by and sum(by.values()) == 0


async def test_member_with_budget_rows_cannot_be_removed_so_balances_stay_whole(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, _, _, ids, t = await _setup(make_actor, db_session)
    await _expense(a, t, ids["a"], 900, [ids["a"], ids["b"]])
    # b holds a share: removal by the owner and leaving are both blocked.
    for actor, who in ((a, "b"), (b, "b")):
        r = await actor.delete(f"/api/trips/{t}/members/{ids[who]}")
        assert r.status_code == 409, r.text
        assert r.json()["code"] == "member_has_budget_entries"
    body = (await a.get(f"/api/trips/{t}/balances")).json()
    by = {x["user_id"]: x["balance_minor"] for x in body["balances"]}
    assert ids["b"] in by and sum(by.values()) == 0


async def test_member_with_only_a_settlement_cannot_be_removed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    r = await a.post(
        f"/api/trips/{t}/settlements",
        {
            "from_user_id": ids["b"],
            "to_user_id": ids["a"],
            "amount_minor": 100,
            "settled_on": "2027-05-02",
        },
    )
    assert r.status_code == 201, r.text
    r = await a.delete(f"/api/trips/{t}/members/{ids['b']}")
    assert r.status_code == 409 and r.json()["code"] == "member_has_budget_entries"
