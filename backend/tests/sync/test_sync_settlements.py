import pytest

from rumbo.budget.fx import get_rate_source
from tests.budget.test_expenses_api import OfflineSource
from tests.sync.test_sync_api import _id, change, pull, push
from tests.sync.test_sync_api import ids as row_ids
from tests.sync.test_sync_expenses import _two_user_trip


@pytest.fixture(autouse=True)
def _offline_fx(monkeypatch):  # type: ignore[no-untyped-def]
    monkeypatch.setattr("rumbo.sync.tables.get_rate_source", OfflineSource)


def settlement_change(id, trip, uid, base=None, **data):  # type: ignore[no-untyped-def]
    body = {
        "trip_id": trip,
        "from_user_id": uid["b"],
        "to_user_id": uid["a"],
        "amount_minor": 500,
        "settled_on": "2027-05-02",
        **data,
    }
    return change("settlements", id, body, base)


async def test_settlement_push_and_pull(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    s = _id()
    r = await push(b, settlement_change(s, t, uid))
    res = r.json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["currency"] == "EUR"
    for actor in (a, b):
        assert row_ids((await pull(actor))["settlements"]) == {s}


async def test_settlement_viewer_rejected_and_delete(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    c = await make_actor("c@example.com")
    s = _id()
    res = (await push(c, settlement_change(s, t, uid))).json()["results"][0]
    assert res["status"] == "rejected"
    row = (await push(a, settlement_change(s, t, uid))).json()["results"][0]["row"]
    d = (await push(a, change("settlements", s, {}, row["version"], deleted=True))).json()
    assert d["results"][0]["status"] == "applied"
    pulled = (await pull(a))["settlements"]
    assert pulled[0]["deleted_at"] is not None


async def test_client_sent_currency_is_ignored(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    res = (await push(b, settlement_change(_id(), t, uid, currency="USD"))).json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["currency"] == "EUR"


async def test_settlement_update_is_rejected_read_only(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    s = _id()
    row = (await push(a, settlement_change(s, t, uid))).json()["results"][0]["row"]
    res = (await push(a, settlement_change(s, t, uid, row["version"], amount_minor=999))).json()[
        "results"
    ][0]
    assert res["status"] == "rejected" and res["code"] == "read_only", res
    stored = (await pull(a))["settlements"][0]
    assert stored["amount_minor"] == 500 and stored["version"] == row["version"]
