"""Wishlist items over sync: roles, conflicts, server-owned added_by, place visibility."""

import uuid

from sqlalchemy import func, text

from rumbo.trips.models import Place
from tests.helpers.sync import (
    _id,
    _two_user_trip,
    change,
    ids,
    pull,
    push,
    trip_change,
    txn_since,
)


def item(id, trip, place, base=None, **data):  # type: ignore[no-untyped-def]
    return change("wishlist_items", id, {"trip_id": trip, "place_id": place, **data}, base)


async def _cached(db_session, name: str = "Mirador") -> str:  # type: ignore[no-untyped-def]
    place = Place(
        name=name,
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    return str(place.id)


async def _create(actor, trip, place, **data):  # type: ignore[no-untyped-def]
    res = (await push(actor, item(_id(), trip, place, **data))).json()["results"][0]
    assert res["status"] == "applied", res
    return res["row"]


async def test_push_pull_round_trip_between_members(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    row = await _create(b, t, place, note="sunset", category="view")
    assert (row["trip_id"], row["place_id"], row["note"], row["position"]) == (
        t,
        place,
        "sunset",
        0,
    )
    assert row["added_by_user_id"] == uid["b"]
    for actor in (a, b):
        body = await pull(actor)
        assert ids(body["wishlist_items"]) == {row["id"]}
        assert place in ids(body["places"])
    r = await push(a, item(row["id"], t, place, base=1, note="golden hour"))
    assert r.json()["results"][0]["status"] == "applied", r.text
    again = (await pull(b))["wishlist_items"][0]
    assert again["note"] == "golden hour" and again["version"] == 2


async def test_positions_append_and_reorder(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    first = await _create(a, t, place)
    second = await _create(a, t, place)
    assert (first["position"], second["position"]) == (0, 1)
    r = await push(a, item(second["id"], t, place, base=1, position=0))
    assert r.json()["results"][0]["status"] == "applied", r.text
    by_id = {x["id"]: x["position"] for x in (await pull(a))["wishlist_items"]}
    assert by_id == {second["id"]: 0, first["id"]: 1}


async def test_viewer_push_is_rejected_per_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    viewer = await make_actor("c@example.com")
    place = await _cached(db_session)
    row = await _create(a, t, place)
    r = await push(
        viewer,
        item(_id(), t, place),
        item(row["id"], t, place, base=1, note="x"),
        change("wishlist_items", row["id"], base=1, deleted=True),
    )
    results = r.json()["results"]
    assert [x["status"] for x in results] == ["rejected"] * 3, r.text
    assert {x["code"] for x in results} == {"forbidden"}
    assert ids((await pull(viewer))["wishlist_items"]) == {row["id"]}  # viewers read
    assert len((await pull(a))["wishlist_items"]) == 1


async def test_foreign_trip_create_is_the_invalid_id_rejection(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    other = await make_actor("other@example.com")
    place = await _cached(db_session)
    row = await _create(a, t, place)
    mine = _id()
    assert (await push(other, trip_change(mine))).status_code == 200
    res = (await push(other, item(row["id"], mine, place))).json()["results"][0]
    assert (res["status"], res["code"], res["message"]) == ("rejected", "invalid", "Invalid id")
    assert res.get("row") is None
    assert (await pull(other))["wishlist_items"] == []
    # a foreign trip id is a plain not-found/forbidden, never a row leak
    res = (await push(other, item(_id(), t, place))).json()["results"][0]
    assert res["status"] == "rejected" and res.get("row") is None


async def test_stale_base_version_conflicts_per_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    row = await _create(a, t, place, note="v1")
    assert (await push(b, item(row["id"], t, place, base=1, note="b"))).status_code == 200
    r = await push(a, item(row["id"], t, place, base=1, note="a"), item(_id(), t, place))
    first, second = r.json()["results"]
    assert first["status"] == "conflict" and first["row"]["note"] == "b"
    assert second["status"] == "applied"


async def test_added_by_cannot_be_spoofed(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    row = await _create(b, t, place, added_by_user_id=uid["a"])
    assert row["added_by_user_id"] == uid["b"]
    r = await push(a, item(row["id"], t, place, base=1, note="n", added_by_user_id=uid["a"]))
    res = r.json()["results"][0]
    assert res["status"] == "applied" and res["row"]["added_by_user_id"] == uid["b"], res


async def test_place_of_an_item_cannot_change(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    place, other_place = await _cached(db_session), await _cached(db_session, "Other")
    row = await _create(a, t, place)
    res = (await push(a, item(row["id"], t, other_place, base=1))).json()["results"][0]
    assert (res["status"], res["code"]) == ("rejected", "invalid")


async def test_delete_is_a_tombstone_and_closes_the_gap(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    first, second = await _create(a, t, place), await _create(a, t, place)
    r = await push(a, change("wishlist_items", first["id"], base=1, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
    rows = {x["id"]: x for x in (await pull(a))["wishlist_items"]}
    assert rows[first["id"]]["deleted_at"] is not None
    assert rows[second["id"]]["position"] == 0


async def test_wishlist_places_reach_members_on_full_and_incremental_pull(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    outsider = await make_actor("out@example.com")
    first_place = await _cached(db_session, "First")
    await _create(a, t, first_place)
    # a place that existed long before the item: only the item makes it newly relevant
    old = await _cached(db_session, "Old")
    await db_session.execute(
        Place.__table__.update()
        .where(Place.id == uuid.UUID(old))
        .values(updated_at=func.now() - text("interval '1 day'"))
    )
    await _create(a, t, old)
    for actor in (a, b):
        assert {first_place, old} <= ids((await pull(actor))["places"])
    delta = await pull(b, since=await txn_since(db_session))
    assert {first_place, old} <= ids(delta["places"])
    assert len(delta["wishlist_items"]) == 2
    # a member who joins later gets the places with the trip on a full pull
    late = await make_actor("late@example.com")
    assert (await a.invite(t, "late@example.com", "viewer")).status_code == 201
    full = await pull(late, full_trips=t)
    assert {first_place, old} <= ids(full["places"])
    for body in (await pull(outsider), await pull(outsider, since=await txn_since(db_session))):
        assert body["wishlist_items"] == []
        assert not ({first_place, old} & ids(body["places"]))


async def test_trip_soft_delete_hides_items(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _ = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    await _create(a, t, place)
    r = await push(a, change("trips", t, base=1, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
    for actor in (a, b):
        body = await pull(actor)
        assert body["wishlist_items"] == []
        assert place not in ids(body["places"])


async def test_create_with_unknown_place_is_rejected(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, _ = await _two_user_trip(make_actor, db_session)
    res = (await push(a, item(_id(), t, _id()))).json()["results"][0]
    assert res["status"] == "rejected"
    assert (await pull(a))["wishlist_items"] == []
