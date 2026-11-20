from rumbo.budget.fx import get_rate_source
from tests.helpers.budget import OfflineSource
from tests.helpers.sync import _id, pull, push, trip_change


def _trip(body: dict, trip_id: str) -> dict:  # type: ignore[type-arg]
    return next(x for x in body["trips"] if x["id"] == trip_id)


async def test_pushed_end_date_before_stored_start_is_rejected(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    r = await push(a, trip_change(t, start_date="2027-05-01", end_date="2027-05-10"))
    assert r.json()["results"][0]["status"] == "applied", r.text
    r = await push(a, trip_change(t, base=1, end_date="2027-04-30"))
    result = r.json()["results"][0]
    assert result["status"] == "rejected" and result["code"] == "invalid", r.text
    trip = _trip(await pull(a), t)
    assert (trip["start_date"], trip["end_date"]) == ("2027-05-01", "2027-05-10")
    assert trip["version"] == 1


async def test_pushed_start_date_after_stored_end_is_rejected(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    r = await push(a, trip_change(t, end_date="2027-05-10"))
    assert r.json()["results"][0]["status"] == "applied", r.text
    r = await push(a, trip_change(t, base=1, start_date="2027-05-11"))
    result = r.json()["results"][0]
    assert result["status"] == "rejected" and result["code"] == "invalid", r.text
    trip = _trip(await pull(a), t)
    assert (trip["start_date"], trip["end_date"]) == (None, "2027-05-10")


async def test_pushed_single_date_inside_stored_range_is_applied(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    await push(a, trip_change(t, start_date="2027-05-01", end_date="2027-05-10"))
    r = await push(a, trip_change(t, base=1, end_date="2027-05-01"))
    assert r.json()["results"][0]["status"] == "applied", r.text
    trip = _trip(await pull(a), t)
    assert trip["end_date"] == "2027-05-01"


async def test_pull_carries_trip_currency_and_push_can_set_it(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, t2 = _id(), _id()
    await push(a, trip_change(t))
    await push(a, trip_change(t2, currency="USD"))
    body = await pull(a)
    assert _trip(body, t)["currency"] == "EUR"
    assert _trip(body, t2)["currency"] == "USD"


async def test_pushed_currency_change_is_rejected_once_the_trip_has_expenses(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    a.app.dependency_overrides[get_rate_source] = OfflineSource
    t = _id()
    await push(a, trip_change(t))
    r = await a.post(
        f"/api/trips/{t}/expenses",
        {
            "category": "food",
            "amount_minor": 1000,
            "currency": "EUR",
            "spent_on": "2027-05-01",
            "split_method": "none",
        },
    )
    assert r.status_code == 201, r.text
    r = await push(a, trip_change(t, base=1, currency="USD"))
    result = r.json()["results"][0]
    assert result["status"] == "rejected" and result["code"] == "trip_currency_locked", r.text
    assert _trip(await pull(a), t)["currency"] == "EUR"
