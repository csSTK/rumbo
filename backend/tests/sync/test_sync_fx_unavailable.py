"""A temporarily missing exchange rate is a retry for the client, not a refusal."""

from datetime import date
from decimal import Decimal

from sqlalchemy import text

from rumbo.budget.fx import get_rate_source
from rumbo.budget.models import FxRate
from tests.helpers.budget import OfflineSource
from tests.helpers.sync import _id, _two_user_trip, push
from tests.sync.test_sync_expenses import expense_change


async def test_missing_rate_answers_retry_and_a_later_push_applies(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    await db_session.execute(text("delete from fx_rates"))
    await db_session.commit()
    eid = _id()
    r = await push(a, expense_change(eid, t, uid, currency="USD"))
    assert r.status_code == 200, r.text
    res = r.json()["results"][0]
    assert res["status"] == "retry" and res["code"] == "FX_RATE_UNAVAILABLE", res
    assert res["row"] is None
    count = await db_session.scalar(text("select count(*) from expenses where id = :i"), {"i": eid})
    assert count == 0

    db_session.add(FxRate(currency="USD", rate_date=date(2027, 5, 1), rate=Decimal("1.1")))
    await db_session.commit()
    r = await push(a, expense_change(eid, t, uid, currency="USD"))
    assert r.json()["results"][0]["status"] == "applied", r.text


async def test_a_refusal_stays_rejected(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    r = await push(a, expense_change(_id(), t, uid, amount_minor=-5))
    assert r.json()["results"][0]["status"] == "rejected", r.text
