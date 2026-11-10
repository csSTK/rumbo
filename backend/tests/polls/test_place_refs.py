"""Poll place refs: a place must be shared cache (external_ref set) or used by a live stop of the
poll's trip. Another user's private places, and private places only in deleted stops, are refused
with the same 422 as a nonexistent place."""

import uuid

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Place
from tests.trips.test_itinerary import _day, _place, _stop, _trip

NOT_FOUND = "place_ids contains a place that does not exist"


async def shared_place(db: AsyncSession) -> str:
    place = Place(
        name="Sintra",
        location=(-9.4, 38.8),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db.add(place)
    await db.commit()
    return str(place.id)


async def _create(actor, trip: str, places: list[str]):  # type: ignore[no-untyped-def]
    body = {"question": "Where to sleep?", "place_ids": places}
    return await actor.post(f"/api/trips/{trip}/polls", body)


async def test_foreign_private_place_is_422_like_nonexistent(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    private = await _place(db_session, "Someone's secret spot")  # private, used by no stop
    ok = await shared_place(db_session)
    foreign = await _create(a, t, [ok, private])
    missing = await _create(a, t, [ok, "00000000-0000-0000-0000-000000000001"])
    assert foreign.status_code == 422
    assert missing.status_code == 422
    assert foreign.json()["message"] == missing.json()["message"] == NOT_FOUND
    assert "Someone's secret spot" not in foreign.text


async def test_private_place_used_only_in_another_trip_is_422(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t1, t2 = await _trip(a), await _trip(a)
    private = await _place(db_session, "Used elsewhere")
    await _stop(a, t1, (await _day(a, t1))["id"], private)
    ok = await shared_place(db_session)
    r = await _create(a, t2, [ok, private])
    assert r.status_code == 422
    assert r.json()["message"] == NOT_FOUND


async def test_shared_cache_place_is_allowed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    shared = await shared_place(db_session)
    other = await shared_place(db_session)
    r = await _create(a, t, [shared, other])
    assert r.status_code == 201, r.text
    assert {x["place"]["id"] for x in r.json()["options"]} == {shared, other}


async def test_private_place_used_by_live_stop_is_allowed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    private = await _place(db_session, "Our campsite")
    await _stop(a, t, (await _day(a, t))["id"], private)
    ok = await shared_place(db_session)
    r = await _create(a, t, [private, ok])
    assert r.status_code == 201, r.text
    assert {x["place"]["id"] for x in r.json()["options"]} == {private, ok}


async def test_private_place_only_in_deleted_stop_is_422(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    day = (await _day(a, t))["id"]
    private = await _place(db_session, "Removed stop")
    stop = await _stop(a, t, day, private)
    assert (await a.delete(f"/api/trips/{t}/stops/{stop['id']}")).status_code == 204
    ok = await shared_place(db_session)
    r = await _create(a, t, [ok, private])
    assert r.status_code == 422
    assert r.json()["message"] == NOT_FOUND
