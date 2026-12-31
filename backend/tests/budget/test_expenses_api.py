import uuid
from datetime import date
from decimal import Decimal

import pytest
from sqlalchemy import select, text
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.budget.models import Expense, ExpenseShare, FxRate
from tests.helpers.budget import _body, _setup


async def _seed_rates(db: AsyncSession) -> None:
    for currency, rate in (("USD", "1.10"), ("GBP", "0.85")):
        db.add(FxRate(rate_date=date(2026, 11, 6), currency=currency, rate=Decimal(rate)))
    await db.flush()


async def test_requires_sign_in_and_membership(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, d, _, t = await _setup(make_actor, db_session)
    assert (await d.get(f"/api/trips/{t}/expenses")).status_code == 404
    assert (await d.post(f"/api/trips/{t}/expenses", _body())).status_code == 404
    a.client.cookies.clear()
    assert (await a.get(f"/api/trips/{t}/expenses")).status_code == 401


async def test_roles_viewer_reads_only(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, c, _, ids, t = await _setup(make_actor, db_session)
    r = await b.post(f"/api/trips/{t}/expenses", _body())
    assert r.status_code == 201, r.text
    e = r.json()
    assert (await c.get(f"/api/trips/{t}/expenses")).status_code == 200
    assert (await c.post(f"/api/trips/{t}/expenses", _body())).status_code == 403
    assert (await c.patch(f"/api/trips/{t}/expenses/{e['id']}", {"note": "x"})).status_code == 403
    assert (await c.delete(f"/api/trips/{t}/expenses/{e['id']}")).status_code == 403


async def test_create_none_has_no_shares_and_defaults_payer(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, _, _, ids, t = await _setup(make_actor, db_session)
    r = await b.post(f"/api/trips/{t}/expenses", _body(note="lunch"))
    assert r.status_code == 201, r.text
    e = r.json()
    assert e["paid_by_user_id"] == ids["b"]
    assert e["amount_trip_minor"] == 1000
    assert e["currency"] == "EUR"
    assert Decimal(e["fx_rate"]) == 1
    assert e["shares"] == []
    assert e["version"] == 1
    assert e["note"] == "lunch"


async def test_equal_split_remainder_to_payer(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    body = _body(
        ids["b"],
        amount_minor=1000,
        split_method="equal",
        shares=[{"user_id": ids[k]} for k in "abc"],
    )
    e = (await a.post(f"/api/trips/{t}/expenses", body)).json()
    by_user = {s["user_id"]: s["share_minor"] for s in e["shares"]}
    assert by_user == {ids["a"]: 333, ids["b"]: 334, ids["c"]: 333}


async def test_equal_without_participants_means_all_members(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    r = await a.post(f"/api/trips/{t}/expenses", _body(split_method="equal"))
    assert r.status_code == 201, r.text
    shares = r.json()["shares"]
    assert {s["user_id"] for s in shares} == set(ids.values())
    assert sum(s["share_minor"] for s in shares) == 1000


async def test_shares_split_by_weight(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    body = _body(
        ids["a"],
        amount_minor=1000,
        split_method="shares",
        shares=[{"user_id": ids["a"], "weight": 2}, {"user_id": ids["b"], "weight": 1}],
    )
    e = (await a.post(f"/api/trips/{t}/expenses", body)).json()
    by_user = {s["user_id"]: (s["share_minor"], s["weight"]) for s in e["shares"]}
    assert by_user == {ids["a"]: (667, 2), ids["b"]: (333, 1)}


async def test_exact_must_sum_to_total(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)

    def exact(x: int, y: int) -> dict:  # type: ignore[type-arg]
        return _body(
            split_method="exact",
            shares=[
                {"user_id": ids["a"], "amount_minor": x},
                {"user_id": ids["b"], "amount_minor": y},
            ],
        )

    r = await a.post(f"/api/trips/{t}/expenses", exact(600, 300))
    assert r.status_code == 422
    r = await a.post(f"/api/trips/{t}/expenses", exact(600, 400))
    assert r.status_code == 201, r.text
    assert sorted(s["share_minor"] for s in r.json()["shares"]) == [400, 600]


async def test_foreign_currency_converted_and_shares_sum(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, ids, t = await _setup(make_actor, db_session, currency="USD")
    body = _body(
        ids["a"],
        amount_minor=1000,
        split_method="exact",
        shares=[
            {"user_id": ids["a"], "amount_minor": 333},
            {"user_id": ids["b"], "amount_minor": 667},
        ],
    )
    r = await a.post(f"/api/trips/{t}/expenses", body)
    assert r.status_code == 201, r.text
    e = r.json()
    assert e["currency"] == "EUR"
    assert e["amount_minor"] == 1000
    assert e["amount_trip_minor"] == 1100
    assert Decimal(e["fx_rate"]) == Decimal("1.1")
    assert sum(s["share_minor"] for s in e["shares"]) == 1100


async def test_trip_currency_is_stored_and_ignores_later_home_currency_change(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    await _seed_rates(db_session)
    a, _, _, _, ids, t = await _setup(make_actor, db_session, currency="GBP")
    await db_session.execute(
        text("UPDATE users SET home_currency = 'USD' WHERE email = 'a@example.com'")
    )
    e = (await a.post(f"/api/trips/{t}/expenses", _body(amount_minor=1000))).json()
    assert e["amount_trip_minor"] == 850


async def test_unknown_currency_is_422(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    r = await a.post(f"/api/trips/{t}/expenses", _body(currency="XAU"))
    assert r.status_code == 422


async def test_create_rejects_withdrawn_bgn_currency(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    r = await a.post(f"/api/trips/{t}/expenses", _body(currency="BGN"))
    assert r.status_code == 422
    assert (await a.get(f"/api/trips/{t}/expenses")).json() == []


async def test_update_rejects_bgn_currency_and_keeps_expense(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    await _seed_rates(db_session)
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    e = (await a.post(f"/api/trips/{t}/expenses", _body(amount_minor=1000))).json()
    r = await a.patch(f"/api/trips/{t}/expenses/{e['id']}", {"currency": "BGN"})
    assert r.status_code == 422
    after = (await a.get(f"/api/trips/{t}/expenses/{e['id']}")).json()
    assert (after["currency"], after["version"]) == ("EUR", 1)


async def test_daily_budget_currency_rejects_bgn(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    r = await a.patch(
        f"/api/trips/{t}", {"daily_budget_minor": 5000, "daily_budget_currency": "BGN"}
    )
    assert r.status_code == 422


async def test_members_only_and_day_of_same_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, d, ids, t = await _setup(make_actor, db_session)
    outsider = str(await db_session.scalar(select(User.id).where(User.email == "d@example.com")))
    r = await a.post(f"/api/trips/{t}/expenses", _body(outsider))
    assert r.status_code == 422
    r = await a.post(
        f"/api/trips/{t}/expenses",
        _body(split_method="equal", shares=[{"user_id": outsider}]),
    )
    assert r.status_code == 422
    other = (await d.post("/api/trips", {"title": "X", "travel_style": "road_trip"})).json()["id"]
    day = (await d.post(f"/api/trips/{other}/days", {})).json()["id"]
    r = await a.post(f"/api/trips/{t}/expenses", _body(day_id=day))
    assert r.status_code == 422
    r = await a.post(f"/api/trips/{t}/expenses", _body(day_id=str(uuid.uuid4())))
    assert r.status_code == 422


async def test_validation_errors(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/expenses"
    assert (await a.post(url, _body(amount_minor=-1))).status_code == 422
    assert (await a.post(url, _body(category="nope"))).status_code == 422
    assert (await a.post(url, _body(split_method="nope"))).status_code == 422
    # none must not carry shares
    r = await a.post(url, _body(shares=[{"user_id": ids["a"]}]))
    assert r.status_code == 422
    # duplicate participants
    dup = [{"user_id": ids["a"], "weight": 1}] * 2
    assert (await a.post(url, _body(split_method="shares", shares=dup))).status_code == 422
    # shares need weights
    assert (
        await a.post(url, _body(split_method="shares", shares=[{"user_id": ids["a"]}]))
    ).status_code == 422


async def test_list_filters_by_day_and_category_and_hides_deleted(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    day = (await a.post(f"/api/trips/{t}/days", {})).json()["id"]
    url = f"/api/trips/{t}/expenses"
    e1 = (await a.post(url, _body(day_id=day, category="fuel"))).json()
    e2 = (await a.post(url, _body(day_id=day, category="food"))).json()
    e3 = (await a.post(url, _body(category="food"))).json()
    assert {x["id"] for x in (await a.get(url)).json()} == {e1["id"], e2["id"], e3["id"]}
    r = await a.get(f"{url}?day_id={day}")
    assert {x["id"] for x in r.json()} == {e1["id"], e2["id"]}
    r = await a.get(f"{url}?category=food")
    assert {x["id"] for x in r.json()} == {e2["id"], e3["id"]}
    r = await a.get(f"{url}?day_id={day}&category=fuel")
    assert [x["id"] for x in r.json()] == [e1["id"]]
    assert (await a.get(f"{url}?category=nope")).status_code == 422
    assert (await a.delete(f"{url}/{e1['id']}")).status_code == 204
    assert e1["id"] not in {x["id"] for x in (await a.get(url)).json()}


async def test_get_one_and_unknown_expense_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    e = (await a.post(f"/api/trips/{t}/expenses", _body())).json()
    assert (await a.get(f"/api/trips/{t}/expenses/{e['id']}")).json()["id"] == e["id"]
    assert (await a.get(f"/api/trips/{t}/expenses/{uuid.uuid4()}")).status_code == 404
    assert (await a.patch(f"/api/trips/{t}/expenses/{uuid.uuid4()}", {})).status_code == 404


async def test_expense_of_another_trip_is_404(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, d, _, t = await _setup(make_actor, db_session)
    e = (await a.post(f"/api/trips/{t}/expenses", _body())).json()
    other = (await d.post("/api/trips", {"title": "X", "travel_style": "road_trip"})).json()["id"]
    assert (await d.get(f"/api/trips/{other}/expenses/{e['id']}")).status_code == 404
    assert (await d.delete(f"/api/trips/{other}/expenses/{e['id']}")).status_code == 404


async def test_client_id_is_used_and_reused_id_conflicts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    eid = str(uuid.uuid4())
    r = await a.post(f"/api/trips/{t}/expenses", _body(id=eid))
    assert r.status_code == 201 and r.json()["id"] == eid
    assert (await a.post(f"/api/trips/{t}/expenses", _body(id=eid))).status_code == 409


async def test_update_amount_recomputes_shares_and_bumps_version(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    body = _body(ids["a"], split_method="equal", shares=[{"user_id": ids[k]} for k in "ab"])
    e = (await a.post(f"/api/trips/{t}/expenses", body)).json()
    r = await a.patch(f"/api/trips/{t}/expenses/{e['id']}", {"amount_minor": 1001})
    assert r.status_code == 200, r.text
    u = r.json()
    assert u["version"] == e["version"] + 1
    assert u["amount_trip_minor"] == 1001
    assert sorted(s["share_minor"] for s in u["shares"]) == [500, 501]
    assert sum(s["share_minor"] for s in u["shares"]) == 1001


async def test_update_only_shares_bumps_expense_version(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    body = _body(ids["a"], split_method="equal", shares=[{"user_id": ids[k]} for k in "ab"])
    e = (await a.post(f"/api/trips/{t}/expenses", body)).json()
    r = await a.patch(
        f"/api/trips/{t}/expenses/{e['id']}",
        {"shares": [{"user_id": ids[k]} for k in "abc"]},
    )
    assert r.status_code == 200, r.text
    u = r.json()
    assert u["version"] == e["version"] + 1
    assert {s["user_id"] for s in u["shares"]} == set(ids.values())
    assert sum(s["share_minor"] for s in u["shares"]) == 1000
    stored = await db_session.scalar(
        select(Expense.version).where(Expense.id == uuid.UUID(e["id"]))
    )
    assert stored == u["version"]


async def test_update_to_none_removes_shares_and_note_only_update_keeps_them(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    body = _body(ids["a"], split_method="equal", shares=[{"user_id": ids[k]} for k in "ab"])
    e = (await a.post(f"/api/trips/{t}/expenses", body)).json()
    u = (await a.patch(f"/api/trips/{t}/expenses/{e['id']}", {"note": "n"})).json()
    assert u["shares"] == e["shares"]
    u = (await a.patch(f"/api/trips/{t}/expenses/{e['id']}", {"split_method": "none"})).json()
    assert u["shares"] == []
    n = await db_session.scalar(
        select(ExpenseShare).where(ExpenseShare.expense_id == uuid.UUID(e["id"])).limit(1)
    )
    assert n is None


async def test_update_exact_without_shares_after_amount_change_is_422(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    body = _body(
        split_method="exact",
        shares=[
            {"user_id": ids["a"], "amount_minor": 400},
            {"user_id": ids["b"], "amount_minor": 600},
        ],
    )
    e = (await a.post(f"/api/trips/{t}/expenses", body)).json()
    r = await a.patch(f"/api/trips/{t}/expenses/{e['id']}", {"amount_minor": 2000})
    assert r.status_code == 422
    r = await a.patch(
        f"/api/trips/{t}/expenses/{e['id']}",
        {
            "amount_minor": 2000,
            "shares": [
                {"user_id": ids["a"], "amount_minor": 800},
                {"user_id": ids["b"], "amount_minor": 1200},
            ],
        },
    )
    assert r.status_code == 200, r.text


async def test_soft_delete_keeps_row_and_bumps_version(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, ids, t = await _setup(make_actor, db_session)
    body = _body(ids["a"], split_method="equal", shares=[{"user_id": ids[k]} for k in "ab"])
    e = (await a.post(f"/api/trips/{t}/expenses", body)).json()
    assert (await a.delete(f"/api/trips/{t}/expenses/{e['id']}")).status_code == 204
    row = await db_session.scalar(
        select(Expense)
        .where(Expense.id == uuid.UUID(e["id"]))
        .execution_options(populate_existing=True)
    )
    assert row is not None and row.deleted_at is not None
    assert row.version == e["version"] + 1
    assert (await a.get(f"/api/trips/{t}/expenses/{e['id']}")).status_code == 404
    assert (await a.patch(f"/api/trips/{t}/expenses/{e['id']}", {"note": "x"})).status_code == 404
    assert (await a.delete(f"/api/trips/{t}/expenses/{e['id']}")).status_code == 204


async def test_random_inputs_always_sum_to_converted_total(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    import random

    await _seed_rates(db_session)
    a, _, _, _, ids, t = await _setup(make_actor, db_session, currency="GBP")
    rng = random.Random(7)  # noqa: S311
    users = list(ids.values())
    for _ in range(25):
        method = rng.choice(["none", "equal", "shares", "exact"])
        who = rng.sample(users, rng.randint(1, 3))
        amount = rng.randint(0, 200_000)
        currency = rng.choice(["EUR", "USD", "GBP"])
        body = _body(rng.choice(users), amount_minor=amount, currency=currency)
        body["split_method"] = method
        if method == "equal":
            body["shares"] = [{"user_id": u} for u in who]
        elif method == "shares":
            body["shares"] = [{"user_id": u, "weight": rng.randint(1, 5)} for u in who]
        elif method == "exact":
            parts = [amount // len(who)] * len(who)
            parts[0] += amount - sum(parts)
            body["shares"] = [
                {"user_id": u, "amount_minor": p} for u, p in zip(who, parts, strict=True)
            ]
        r = await a.post(f"/api/trips/{t}/expenses", body)
        assert r.status_code == 201, r.text
        e = r.json()
        if method == "none":
            assert e["shares"] == []
        else:
            assert sum(s["share_minor"] for s in e["shares"]) == e["amount_trip_minor"]


async def _booking(actor, trip_id):  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip_id}/bookings", {"type": "accommodation"})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def test_booking_id_must_be_a_live_booking_of_the_same_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, d, ids, t = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/expenses"
    other = (await d.post("/api/trips", {"title": "X", "travel_style": "road_trip"})).json()["id"]
    foreign = await _booking(d, other)
    assert (await a.post(url, _body(booking_id=foreign))).status_code == 422
    assert (await a.post(url, _body(booking_id=str(uuid.uuid4())))).status_code == 422
    gone = await _booking(a, t)
    assert (await a.delete(f"/api/trips/{t}/bookings/{gone}")).status_code == 204
    assert (await a.post(url, _body(booking_id=gone))).status_code == 422
    ok = await _booking(a, t)
    r = await a.post(url, _body(booking_id=ok))
    assert r.status_code == 201, r.text
    assert r.json()["booking_id"] == ok


async def test_update_booking_id_is_checked_too(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, d, _, t = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/expenses"
    e = (await a.post(url, _body())).json()
    other = (await d.post("/api/trips", {"title": "X", "travel_style": "road_trip"})).json()["id"]
    foreign = await _booking(d, other)
    assert (await a.patch(f"{url}/{e['id']}", {"booking_id": foreign})).status_code == 422
    assert (await a.patch(f"{url}/{e['id']}", {"booking_id": str(uuid.uuid4())})).status_code == 422
    ok = await _booking(a, t)
    r = await a.patch(f"{url}/{e['id']}", {"booking_id": ok})
    assert r.status_code == 200 and r.json()["booking_id"] == ok
    assert (await a.patch(f"{url}/{e['id']}", {"booking_id": None})).json()["booking_id"] is None


async def test_second_live_expense_for_a_booking_is_refused_with_code(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/expenses"
    booking = await _booking(a, t)
    first = await a.post(url, _body(booking_id=booking))
    assert first.status_code == 201, first.text
    r = await a.post(url, _body(booking_id=booking))
    assert r.status_code == 409 and r.json()["code"] == "booking_expense_exists"
    # A soft-deleted expense does not block a new one.
    assert (await a.delete(f"{url}/{first.json()['id']}")).status_code == 204
    assert (await a.post(url, _body(booking_id=booking))).status_code == 201


async def test_update_to_a_booking_with_a_live_expense_is_refused(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/expenses"
    b1, b2 = await _booking(a, t), await _booking(a, t)
    e1 = (await a.post(url, _body(booking_id=b1))).json()
    e2 = (await a.post(url, _body())).json()
    r = await a.patch(f"{url}/{e2['id']}", {"booking_id": b1})
    assert r.status_code == 409 and r.json()["code"] == "booking_expense_exists"
    # Its own booking does not count; a free booking is fine.
    assert (await a.patch(f"{url}/{e1['id']}", {"booking_id": b1})).status_code == 200
    assert (await a.patch(f"{url}/{e1['id']}", {"booking_id": b2})).status_code == 200
    assert (await a.patch(f"{url}/{e2['id']}", {"booking_id": b1})).status_code == 200


@pytest.mark.parametrize(("code", "amount"), [("VND", 120000), ("ARS", 4550), ("RSD", 990)])
async def test_expense_in_the_trips_own_currency_needs_no_ecb_rate(  # type: ignore[no-untyped-def]
    make_actor, db_session, code, amount
) -> None:
    a, _, _, _, ids, t = await _setup(make_actor, db_session, currency=code)
    body = _body(
        ids["a"],
        amount_minor=amount,
        currency=code,
        split_method="equal",
        shares=[{"user_id": ids[k]} for k in "ab"],
    )
    r = await a.post(f"/api/trips/{t}/expenses", body)
    assert r.status_code == 201, (code, r.text)
    e = r.json()
    assert (e["currency"], e["amount_minor"], e["amount_trip_minor"]) == (code, amount, amount)
    assert Decimal(e["fx_rate"]) == 1
    assert sum(s["share_minor"] for s in e["shares"]) == amount
    r = await a.patch(f"/api/trips/{t}/expenses/{e['id']}", {"amount_minor": amount + 1})
    assert r.status_code == 200, r.text


async def test_foreign_currency_without_an_ecb_rate_is_refused_on_a_vnd_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    await _seed_rates(db_session)
    a, _, _, _, _, t = await _setup(make_actor, db_session, currency="VND")
    r = await a.post(f"/api/trips/{t}/expenses", _body(currency="USD"))
    assert r.status_code == 422
    assert r.json()["code"] == "UNKNOWN_CURRENCY"
