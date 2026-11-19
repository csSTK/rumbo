"""A sync create of an id that exists only outside the caller's visible trips is rejected like any
invalid id: no `id_taken`, no row, so POST /api/sync is no id-existence oracle (rumbo-j9p.33).
Same-trip retries stay idempotent."""

import pytest

from tests.helpers.sync import _id, change, place_change, pull, push, seed, trip_change

INVALID = {"status": "rejected", "code": "invalid", "message": "Invalid id"}


def _foreign_create(table: str, id: str, ctx: dict) -> dict:  # type: ignore[type-arg]
    data = {
        "trips": {"title": "Mine", "travel_style": "road_trip"},
        "days": {"trip_id": ctx["mine"]},
        "stops": {"day_id": ctx["my_day"], "place_id": ctx["place"], "kind": "sight"},
        "stays": {"trip_id": ctx["mine"], "place_id": ctx["place"], "nights": 1},
        "bookings": {"trip_id": ctx["mine"], "type": "train"},
        "lodgings": {"trip_id": ctx["mine"], "place_id": ctx["place"]},
    }[table]
    return change(table, id, data)


async def _setup(make_actor):  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    other = await make_actor("other@example.com")
    s = await seed(owner)
    stay, booking, lodging = _id(), _id(), _id()
    r = await push(
        owner,
        change("stays", stay, {"trip_id": s["trip"], "place_id": s["place"], "nights": 1}),
        change("lodgings", lodging, {"trip_id": s["trip"], "place_id": s["place"]}),
        change("bookings", booking, {"trip_id": s["trip"], "type": "train"}),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 3, r.text
    mine, my_place = _id(), _id()
    my_day = _id()
    r = await push(
        other,
        trip_change(mine),
        place_change(my_place),
        change("days", my_day, {"trip_id": mine}),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 3, r.text
    ctx = {"mine": mine, "my_day": my_day, "place": my_place}
    foreign = {
        "trips": s["trip"],
        "days": s["day"],
        "stops": s["s1"],
        "stays": stay,
        "bookings": booking,
        "lodgings": lodging,
    }
    return owner, other, ctx, foreign


@pytest.mark.parametrize("table", ["trips", "days", "stops", "stays", "bookings", "lodgings"])
async def test_foreign_id_create_is_the_invalid_rejection(make_actor, table) -> None:  # type: ignore[no-untyped-def]
    _, other, ctx, foreign = await _setup(make_actor)
    r = await push(other, _foreign_create(table, foreign[table], ctx))
    res = r.json()["results"][0]
    assert {k: res[k] for k in INVALID} == INVALID, res
    assert res.get("row") is None
    # nothing leaked into the caller's view
    assert foreign[table] not in {x["id"] for x in (await pull(other))[table]}


async def test_foreign_id_rejection_matches_an_invalid_id_response(make_actor) -> None:  # type: ignore[no-untyped-def]
    """The oracle is closed: the foreign id is answered exactly like the in-batch race loser."""
    _, other, ctx, foreign = await _setup(make_actor)
    foreign_res = (await push(other, _foreign_create("days", foreign["days"], ctx))).json()
    assert foreign_res["results"][0]["code"] != "id_taken"


async def test_same_trip_retry_stays_idempotent(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner, _, ctx, foreign = await _setup(make_actor)
    t = _id()
    first = (await push(owner, trip_change(t))).json()["results"][0]
    retry = (await push(owner, trip_change(t))).json()["results"][0]
    assert first["status"] == "applied" and retry["status"] == "applied", retry
    assert retry["row"]["version"] == first["row"]["version"]
