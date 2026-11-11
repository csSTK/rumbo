from tests.helpers.sync import _id, change, place_change, pull, push, trip_change
from tests.helpers.trips import _day, _place, _stop, _trip


async def test_same_push_create_place_then_stop_works(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, d, p, s = _id(), _id(), _id(), _id()
    r = await push(
        a,
        trip_change(t),
        change("days", d, {"trip_id": t, "position": 0}),
        place_change(p),
        change("stops", s, {"day_id": d, "place_id": p, "position": 0}),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 4, r.text
    assert s in {x["id"] for x in (await pull(a))["stops"]}


async def test_push_stop_with_foreign_referenced_private_place_is_rejected(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    ot = await _trip(owner)
    od = await _day(owner, ot)
    p = await _place(db_session, "Secret")
    await _stop(owner, ot, od["id"], p)
    b = await make_actor("b@example.com")
    t, d, s = _id(), _id(), _id()
    r = await push(
        b,
        trip_change(t),
        change("days", d, {"trip_id": t, "position": 0}),
        change("stops", s, {"day_id": d, "place_id": p, "position": 0}),
    )
    statuses = [x["status"] for x in r.json()["results"]]
    assert statuses[0] == "applied" and statuses[2] != "applied", r.text
    assert s not in {x["id"] for x in (await pull(b))["stops"]}
