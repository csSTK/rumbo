"""Journal entries are tombstoned (text cleared, version bumped) with their day."""

import uuid

from rumbo.trips.models import Place
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.sync import _id, change, pull, push, seed


async def _entry(actor, day):  # type: ignore[no-untyped-def]
    entry = change("journal_entries", _id(), {"day_id": day, "text": "Hi"})
    res = (await push(actor, entry)).json()
    assert res["results"][0]["status"] == "applied", res
    return res["results"][0]["row"]


async def _pulled(actor):  # type: ignore[no-untyped-def]
    return {e["id"]: e for e in (await pull(actor))["journal_entries"]}


def _assert_gone(pulled, row):  # type: ignore[no-untyped-def]
    assert pulled[row["id"]]["deleted_at"] is not None
    assert pulled[row["id"]]["text"] == ""
    assert pulled[row["id"]]["version"] > row["version"]


async def test_day_delete_tombstones_its_journal_entries(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    s = await seed(a)
    other = _id()
    await push(a, change("days", other, {"trip_id": s["trip"], "title": "Day 2"}))
    gone = await _entry(a, s["day"])
    kept = await _entry(a, other)
    r = await a.delete(f"/api/trips/{s['trip']}/days/{s['day']}")
    assert r.status_code == 204, r.text
    pulled = await _pulled(a)
    _assert_gone(pulled, gone)
    assert pulled[kept["id"]]["deleted_at"] is None and pulled[kept["id"]]["text"] == "Hi"


async def test_stay_nights_shrink_and_delete_with_days_tombstone_entries(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    s = await seed(a)
    t = s["trip"]
    place = Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    stay = (await a.post(f"/api/trips/{t}/stays", {"place_id": str(place.id), "nights": 3})).json()
    days = [d for d in (await pull(a))["days"] if d["stay_id"] == stay["id"]]
    days.sort(key=lambda d: d["position"])
    rows = [await _entry(a, d["id"]) for d in days]
    r = await a.patch(f"/api/trips/{t}/stays/{stay['id']}", {"nights": 2})
    assert r.status_code == 200, r.text
    pulled = await _pulled(a)
    _assert_gone(pulled, rows[2])
    assert pulled[rows[0]["id"]]["deleted_at"] is None
    r = await a.delete(f"/api/trips/{t}/stays/{stay['id']}?delete_days=true")
    assert r.status_code == 204, r.text
    pulled = await _pulled(a)
    _assert_gone(pulled, rows[0])
    _assert_gone(pulled, rows[1])


async def test_stay_delete_keeping_days_keeps_entries(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    s = await seed(a)
    t = s["trip"]
    place = Place(
        name="Porto",
        location=(-8.61, 41.15),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    stay = (await a.post(f"/api/trips/{t}/stays", {"place_id": str(place.id), "nights": 1})).json()
    day = next(d for d in (await pull(a))["days"] if d["stay_id"] == stay["id"])
    row = await _entry(a, day["id"])
    r = await a.delete(f"/api/trips/{t}/stays/{stay['id']}")
    assert r.status_code == 204, r.text
    assert (await _pulled(a))[row["id"]]["deleted_at"] is None
