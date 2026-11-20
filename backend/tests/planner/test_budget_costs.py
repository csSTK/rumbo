"""Bookings and expenses feed the per-day budget check, in the daily budget's currency."""

from datetime import date
from decimal import Decimal

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.budget.fx import get_rate_source
from rumbo.budget.models import FxRate
from tests.helpers.budget import OfflineSource, _body
from tests.helpers.trips import _day, _trip


@pytest.fixture(autouse=True)
def offline_fx(monkeypatch: pytest.MonkeyPatch) -> None:
    """The planner calls fx.convert directly; the ECB is never reached."""
    monkeypatch.setattr("rumbo.budget.fx.get_rate_source", OfflineSource)


async def _budget_issues(a, t: str) -> list[dict]:  # type: ignore[no-untyped-def]
    r = await a.get(f"/api/trips/{t}/feasibility")
    return [i for i in r.json() if i["code"] == "budget"]


async def _setup(make_actor, **trip):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    t = await _trip(
        a,
        start_date="2026-11-09",
        daily_budget_minor=10000,
        daily_budget_currency="EUR",
        currency="EUR",
        **trip,
    )
    d0 = await _day(a, t)
    d1 = await _day(a, t)
    return a, t, d0, d1


async def test_booking_pushes_its_start_day_over_budget(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, t, d0, d1 = await _setup(make_actor)
    r = await a.post(
        f"/api/trips/{t}/bookings",
        {
            "type": "accommodation",
            "starts_at": "2026-11-09T14:00:00Z",
            "ends_at": "2026-11-11T10:00:00Z",
            "price_minor": 15000,
            "currency": "EUR",
        },
    )
    assert r.status_code == 201, r.text
    issues = await _budget_issues(a, t)
    # a multi-day booking counts once, on its start day
    assert [i["day_id"] for i in issues] == [d0["id"]]
    assert issues[0]["params"]["total_minor"] == 15000


async def test_expense_counts_on_its_day(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, t, d0, d1 = await _setup(make_actor)
    r = await a.post(f"/api/trips/{t}/expenses", _body(amount_minor=12000, spent_on="2026-11-10"))
    assert r.status_code == 201, r.text
    assert [i["day_id"] for i in await _budget_issues(a, t)] == [d1["id"]]


async def test_expense_from_a_booking_is_not_counted_twice(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, t, d0, d1 = await _setup(make_actor)
    b = await a.post(
        f"/api/trips/{t}/bookings",
        {
            "type": "activity",
            "starts_at": "2026-11-09T10:00:00Z",
            "price_minor": 6000,
            "currency": "EUR",
        },
    )
    assert b.status_code == 201, b.text
    r = await a.post(
        f"/api/trips/{t}/expenses",
        _body(amount_minor=6000, spent_on="2026-11-09", booking_id=b.json()["id"]),
    )
    assert r.status_code == 201, r.text
    assert await _budget_issues(a, t) == []  # 60 once, not 120


async def test_costs_are_converted_into_the_budget_currency(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a, t, d0, _ = await _setup(make_actor)
    db_session.add(FxRate(rate_date=date(2026, 11, 6), currency="USD", rate=Decimal("2")))
    await db_session.commit()
    r = await a.post(
        f"/api/trips/{t}/bookings",
        {
            "type": "activity",
            "starts_at": "2026-11-09T10:00:00Z",
            "price_minor": 30000,  # 300 USD = 150 EUR at 2 USD/EUR
            "currency": "USD",
        },
    )
    assert r.status_code == 201, r.text
    issues = await _budget_issues(a, t)
    assert [i["params"]["total_minor"] for i in issues] == [15000]


async def test_cost_under_budget_or_without_rate_raises_no_issue(make_actor) -> None:  # type: ignore[no-untyped-def]
    a, t, *_ = await _setup(make_actor)
    ok = await a.post(
        f"/api/trips/{t}/bookings",
        {
            "type": "activity",
            "starts_at": "2026-11-09T10:00:00Z",
            "price_minor": 5000,
            "currency": "EUR",
        },
    )
    assert ok.status_code == 201
    # a currency without any cached rate is skipped instead of failing the check
    nr = await a.post(
        f"/api/trips/{t}/bookings",
        {
            "type": "activity",
            "starts_at": "2026-11-09T11:00:00Z",
            "price_minor": 99999999,
            "currency": "JPY",
        },
    )
    assert nr.status_code == 201, nr.text
    r = await a.get(f"/api/trips/{t}/feasibility")
    assert r.status_code == 200
    assert await _budget_issues(a, t) == []
