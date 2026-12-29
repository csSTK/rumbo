"""One user's own batch must not conflict with itself: a delete or move renumbers the siblings and
bumps their versions, so a later change of a sibling in the same push carries a stale
base_version. A row whose version only moved during this push (it matched the base when the push
started) is not a conflict; a foreign edit made before the push still is."""

import uuid

from rumbo.trips.models import Place
from tests.helpers.sync import _id, _two_user_trip, change, place_change, pull, push, trip_change


async def _statuses(r) -> list[str]:  # type: ignore[no-untyped-def]
    return [x["status"] for x in r.json()["results"]]


async def _stops(a, n: int = 3):  # type: ignore[no-untyped-def]
    t, p, d = _id(), _id(), _id()
    stops = [_id() for _ in range(n)]
    r = await push(
        a,
        trip_change(t),
        place_change(p),
        change("days", d, {"trip_id": t}),
        *(
            change("stops", s, {"day_id": d, "place_id": p, "kind": "sight", "position": i})
            for i, s in enumerate(stops)
        ),
    )
    assert set(await _statuses(r)) == {"applied"}, r.text
    return t, d, stops


def _live(body, table, **where):  # type: ignore[no-untyped-def]
    rows = [
        x
        for x in body[table]
        if x["deleted_at"] is None and all(x.get(k) == v for k, v in where.items())
    ]
    return sorted(rows, key=lambda x: x["position"])


async def test_two_stop_deletes_of_one_day_replay_without_conflicts(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _t, d, (s0, s1, s2, s3) = await _stops(a, 4)
    r = await push(
        a, change("stops", s0, base=1, deleted=True), change("stops", s1, base=1, deleted=True)
    )
    assert await _statuses(r) == ["applied"] * 2, r.text
    live = _live(await pull(a), "stops", day_id=d)
    assert [x["id"] for x in live] == [s2, s3] and [x["position"] for x in live] == [0, 1]


async def test_stop_delete_then_note_edit_of_a_later_stop(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _t, d, (s0, s1, s2) = await _stops(a)
    r = await push(
        a, change("stops", s0, base=1, deleted=True), change("stops", s2, {"notes": "hi"}, base=1)
    )
    assert await _statuses(r) == ["applied"] * 2, r.text
    live = _live(await pull(a), "stops", day_id=d)
    assert [(x["id"], x["notes"]) for x in live] == [(s1, None), (s2, "hi")]


async def test_stop_move_then_edit_of_a_neighbour(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _t, d, (s0, s1, s2) = await _stops(a)
    r = await push(
        a,
        change("stops", s2, {"position": 0}, base=1),
        change("stops", s0, {"notes": "n"}, base=1),
    )
    assert await _statuses(r) == ["applied"] * 2, r.text
    live = _live(await pull(a), "stops", day_id=d)
    assert [x["id"] for x in live] == [s2, s0, s1] and live[1]["notes"] == "n"


async def test_foreign_edit_of_the_same_stop_before_the_push_still_conflicts(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    p, d, s0, s1 = _id(), _id(), _id(), _id()
    r = await push(
        a,
        place_change(p),
        change("days", d, {"trip_id": t}),
        change("stops", s0, {"day_id": d, "place_id": p, "kind": "sight", "position": 0}),
        change("stops", s1, {"day_id": d, "place_id": p, "kind": "sight", "position": 1}),
    )
    assert set(await _statuses(r)) == {"applied"}, r.text
    r = await push(b, change("stops", s1, {"notes": "theirs"}, base=1))
    assert await _statuses(r) == ["applied"], r.text
    r = await push(
        a, change("stops", s0, base=1, deleted=True), change("stops", s1, {"notes": "mine"}, base=1)
    )
    assert await _statuses(r) == ["applied", "conflict"], r.text
    live = _live(await pull(a), "stops", day_id=d)
    assert [x["notes"] for x in live] == ["theirs"]


async def test_two_day_deletes_replay_without_conflicts(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, ds = _id(), [_id() for _ in range(4)]
    r = await push(
        a,
        trip_change(t),
        *(change("days", x, {"trip_id": t, "position": i}) for i, x in enumerate(ds)),
    )
    assert set(await _statuses(r)) == {"applied"}, r.text
    r = await push(
        a,
        change("days", ds[0], base=1, deleted=True),
        change("days", ds[1], base=1, deleted=True),
        change("days", ds[3], {"title": "Last"}, base=1),
    )
    assert await _statuses(r) == ["applied"] * 3, r.text
    live = _live(await pull(a), "days", trip_id=t)
    assert [(x["id"], x["position"], x["title"]) for x in live] == [
        (ds[2], 0, None),
        (ds[3], 1, "Last"),
    ]


async def test_packing_delete_then_tick_a_later_item(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _b, t, _uid = await _two_user_trip(make_actor, db_session)
    items = [_id() for _ in range(3)]
    r = await push(
        a,
        *(
            change("checklist_items", x, {"trip_id": t, "title": f"i{i}"})
            for i, x in enumerate(items)
        ),
    )
    assert set(await _statuses(r)) == {"applied"}, r.text
    r = await push(
        a,
        change("checklist_items", items[0], base=1, deleted=True),
        change("checklist_items", items[2], {"checked_at": "2027-01-01T00:00:00Z"}, base=1),
    )
    assert await _statuses(r) == ["applied"] * 2, r.text
    live = _live(await pull(a), "checklist_items", trip_id=t)
    assert [(x["id"], x["position"], x["checked_at"] is not None) for x in live] == [
        (items[1], 0, False),
        (items[2], 1, True),
    ]


async def test_foreign_edit_of_a_packing_item_still_conflicts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _uid = await _two_user_trip(make_actor, db_session)
    items = [_id() for _ in range(2)]
    await push(
        a,
        *(
            change("checklist_items", x, {"trip_id": t, "title": f"i{i}"})
            for i, x in enumerate(items)
        ),
    )
    await push(b, change("checklist_items", items[1], {"title": "theirs"}, base=1))
    r = await push(
        a,
        change("checklist_items", items[0], base=1, deleted=True),
        change("checklist_items", items[1], {"title": "mine"}, base=1),
    )
    assert await _statuses(r) == ["applied", "conflict"], r.text


async def test_wishlist_deletes_replay_without_conflicts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _b, t, _uid = await _two_user_trip(make_actor, db_session)
    place = Place(
        name="Mirador",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    ws = [_id() for _ in range(4)]
    r = await push(
        a,
        *(change("wishlist_items", w, {"trip_id": t, "place_id": str(place.id)}) for w in ws),
    )
    assert set(await _statuses(r)) == {"applied"}, r.text
    r = await push(
        a,
        change("wishlist_items", ws[0], base=1, deleted=True),
        change("wishlist_items", ws[1], base=1, deleted=True),
        change("wishlist_items", ws[3], {"note": "n"}, base=1),
    )
    assert await _statuses(r) == ["applied"] * 3, r.text
    live = _live(await pull(a), "wishlist_items", trip_id=t)
    assert [(x["id"], x["position"], x["note"]) for x in live] == [
        (ws[2], 0, None),
        (ws[3], 1, "n"),
    ]


async def test_push_answer_reports_the_neighbours_it_renumbered(make_actor) -> None:  # type: ignore[no-untyped-def]
    """A move of s2 to the top renumbers s0 and s1: the answer says so (id, version before and
    after), so a client with a change of them still queued can move its base_version along; a later
    change of s1 on the reported version applies."""
    a = await make_actor("a@example.com")
    _t, _d, (s0, s1, s2) = await _stops(a)
    r = await push(a, change("stops", s2, {"position": 0}, base=1))
    assert await _statuses(r) == ["applied"], r.text
    bumped = {(x["id"], x["before"], x["after"]) for x in r.json()["bumped"]}
    assert bumped == {(s0, 1, 2), (s1, 1, 2)}
    r = await push(a, change("stops", s1, {"notes": "late"}, base=2))
    assert await _statuses(r) == ["applied"], r.text
