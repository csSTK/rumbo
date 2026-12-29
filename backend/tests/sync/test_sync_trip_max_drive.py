from tests.helpers.sync import _id, pull, push, trip_change


async def test_push_rejects_zero_max_drive_minutes_as_invalid(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    r = await push(a, trip_change(t, max_drive_minutes_per_day=240))
    assert r.json()["results"][0]["status"] == "applied", r.text
    r = await push(a, trip_change(t, base=1, max_drive_minutes_per_day=0))
    res = r.json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res
    rows = [x for x in (await pull(a))["trips"] if x["id"] == t]
    assert [x["max_drive_minutes_per_day"] for x in rows] == [240]


async def test_push_accepts_null_max_drive_minutes(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    r = await push(a, trip_change(t, max_drive_minutes_per_day=None))
    assert r.json()["results"][0]["status"] == "applied", r.text


async def test_push_rejects_max_drive_minutes_above_a_day_as_invalid(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    r = await push(a, trip_change(t, max_drive_minutes_per_day=240))
    assert r.json()["results"][0]["status"] == "applied", r.text
    for bad in (1441, 3_000_000_000):
        r = await push(a, trip_change(t, base=1, max_drive_minutes_per_day=bad))
        assert r.status_code == 200, r.text
        res = r.json()["results"][0]
        assert res["status"] == "rejected" and res["code"] == "invalid", res
    rows = [x for x in (await pull(a))["trips"] if x["id"] == t]
    assert [x["max_drive_minutes_per_day"] for x in rows] == [240]
