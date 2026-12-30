from datetime import date
from decimal import Decimal

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.budget.models import FxRate
from tests.helpers.budget import _setup


async def _seed(db: AsyncSession) -> None:
    for currency, rate in (("USD", "1.25"), ("JPY", "160")):
        db.add(FxRate(rate_date=date(2026, 11, 6), currency=currency, rate=Decimal(rate)))
    await db.flush()


async def test_budget_rate_converts_budget_currency_to_trip_currency(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    await _seed(db_session)
    a, _, c, _, _, t = await _setup(make_actor, db_session)
    await a.patch(f"/api/trips/{t}", {"daily_budget_minor": 5000, "daily_budget_currency": "USD"})
    r = await c.get(f"/api/trips/{t}/budget-rate")  # a viewer may read it
    assert r.status_code == 200, r.text
    body = r.json()
    assert (body["from_currency"], body["to_currency"]) == ("USD", "EUR")
    assert Decimal(body["rate"]) == Decimal("0.8")  # 1 USD = 1/1.25 EUR
    assert body["rate_date"] == "2026-11-06"


async def test_budget_rate_is_one_without_another_budget_currency(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    r = await a.get(f"/api/trips/{t}/budget-rate")
    assert r.status_code == 200, r.text
    assert Decimal(r.json()["rate"]) == 1 and r.json()["rate_date"] is None


async def test_budget_rate_is_unavailable_without_any_rate(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, _, _, _, t = await _setup(make_actor, db_session)
    await a.patch(f"/api/trips/{t}", {"daily_budget_minor": 5000, "daily_budget_currency": "USD"})
    r = await a.get(f"/api/trips/{t}/budget-rate")
    assert r.status_code == 503
    assert r.json()["code"] == "FX_RATE_UNAVAILABLE"


async def test_budget_rate_rejects_access_to_foreign_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    await _seed(db_session)
    a, _, _, d, _, t = await _setup(make_actor, db_session)
    await a.patch(f"/api/trips/{t}", {"daily_budget_minor": 5000, "daily_budget_currency": "USD"})
    assert (await d.get(f"/api/trips/{t}/budget-rate")).status_code == 404
