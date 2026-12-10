import uuid
from datetime import UTC, datetime

from tests.helpers.sync import _id, invite, pull, push, seed, trip_change
from tests.sync.test_sync_trip_destination import _cached


async def test_push_and_pull_carry_origin(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t = _id()
    r = await push(a, trip_change(t, origin_place_id=str(place.id)))
    assert r.json()["results"][0]["status"] == "applied", r.text
    pulled = await pull(a)
    assert [x["origin_place_id"] for x in pulled["trips"] if x["id"] == t] == [str(place.id)]
    assert str(place.id) in [p["id"] for p in pulled["places"]]
    r = await push(a, trip_change(t, base=1, origin_place_id=None))
    assert r.json()["results"][0]["status"] == "applied", r.text
    rows = (await pull(a))["trips"]
    assert [x["origin_place_id"] for x in rows if x["id"] == t] == [None]


async def test_invalid_origin_is_rejected_per_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    gone_id = str((await _cached(db_session, "Gone", deleted_at=datetime.now(UTC))).id)
    sb = await seed(b)
    r = await push(
        a,
        trip_change(_id(), origin_place_id=str(uuid.uuid4())),
        trip_change(_id(), origin_place_id=gone_id),
        trip_change(_id(), origin_place_id=sb["place"]),
        trip_change(_id()),
    )
    statuses = [x["status"] for x in r.json()["results"]]
    assert statuses == ["rejected"] * 3 + ["applied"], r.text


async def test_viewer_cannot_change_origin_via_sync(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    t = _id()
    await push(a, trip_change(t))
    await invite(a, t, "b@example.com", "viewer")
    place = await _cached(db_session)
    r = await push(b, trip_change(t, base=1, origin_place_id=str(place.id)))
    result = r.json()["results"][0]
    assert result["status"] == "rejected" and result["code"] == "forbidden", r.text
    rows = (await pull(a))["trips"]
    assert [x["origin_place_id"] for x in rows if x["id"] == t] == [None]
