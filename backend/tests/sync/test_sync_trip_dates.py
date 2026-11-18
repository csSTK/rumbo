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
