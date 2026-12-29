"""What the device pushes after its own reorders must end in the local order without a conflict.

The client queues the final position of every row a move shifted and pushes them ascending, so
the server (which inserts at a position, shifts the others and bumps their versions) lands the
same order. A create that shifts its siblings bumps them too, so a queued change of a shifted
sibling in the same push is no conflict either. A foreign edit still is."""

from tests.helpers.sync import _id, _two_user_trip, change, place_change, pull, push, trip_change


def _statuses(r) -> list[str]:  # type: ignore[no-untyped-def]
    return [x["status"] for x in r.json()["results"]]


def _order(body, table, **where):  # type: ignore[no-untyped-def]
    rows = [
        x
        for x in body[table]
        if x["deleted_at"] is None and all(x.get(k) == v for k, v in where.items())
    ]
    return [x["id"] for x in sorted(rows, key=lambda x: x["position"])]


async def _day_with_stops(a, n: int):  # type: ignore[no-untyped-def]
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
    assert set(_statuses(r)) == {"applied"}, r.text
    return t, p, d, stops


async def test_optimise_order_of_five_stops_lands_the_proposed_order(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _t, _p, d, (s0, s1, s2, s3, s4) = await _day_with_stops(a, 5)
    # [s0..s4] -> [s0, s4, s2, s3, s1]: every stop whose slot changed, ascending by target.
    r = await push(
        a,
        change("stops", s4, {"position": 1}, base=1),
        change("stops", s2, {"position": 2}, base=1),
        change("stops", s3, {"position": 3}, base=1),
        change("stops", s1, {"position": 4}, base=1),
    )
    assert _statuses(r) == ["applied"] * 4, r.text
    assert _order(await pull(a), "stops", day_id=d) == [s0, s4, s2, s3, s1]


async def test_reversing_a_day_lands_the_reverse_order(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _t, _p, d, (s0, s1, s2, s3) = await _day_with_stops(a, 4)
    r = await push(
        a,
        change("stops", s3, {"position": 0}, base=1),
        change("stops", s2, {"position": 1}, base=1),
        change("stops", s1, {"position": 2}, base=1),
        change("stops", s0, {"position": 3}, base=1),
    )
    assert _statuses(r) == ["applied"] * 4, r.text
    assert _order(await pull(a), "stops", day_id=d) == [s3, s2, s1, s0]


async def test_delete_then_create_then_move_of_a_new_stop(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _t, p, d, (s0, s1, s2) = await _day_with_stops(a, 3)
    n = _id()
    # Offline: add n, delete s0, drag n to second place: local [s1, n, s2]. The delete goes first.
    r = await push(
        a,
        change("stops", s0, base=1, deleted=True),
        change("stops", n, {"day_id": d, "place_id": p, "kind": "sight", "position": 1}),
        change("stops", s2, {"position": 2}, base=1),
    )
    assert _statuses(r) == ["applied"] * 3, r.text
    assert _order(await pull(a), "stops", day_id=d) == [s1, n, s2]


async def test_stop_created_at_a_position_then_note_edit_of_a_shifted_stop(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _t, p, d, (s0, s1, s2) = await _day_with_stops(a, 3)
    n = _id()
    r = await push(
        a,
        change("stops", n, {"day_id": d, "place_id": p, "kind": "sight", "position": 0}),
        change("stops", s1, {"notes": "later"}, base=1),
    )
    assert _statuses(r) == ["applied"] * 2, r.text
    body = await pull(a)
    assert _order(body, "stops", day_id=d) == [n, s0, s1, s2]
    assert {x["id"]: x["notes"] for x in body["stops"]}[s1] == "later"


async def test_day_created_at_a_position_then_title_edit_of_a_shifted_day(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    ds = [_id() for _ in range(3)]
    r = await push(
        a,
        trip_change(t),
        *(change("days", x, {"trip_id": t, "position": i}) for i, x in enumerate(ds)),
    )
    assert set(_statuses(r)) == {"applied"}, r.text
    n = _id()
    r = await push(
        a,
        change("days", n, {"trip_id": t, "position": 0}),
        change("days", ds[1], {"title": "Walk"}, base=1),
    )
    assert _statuses(r) == ["applied"] * 2, r.text
    assert _order(await pull(a), "days", trip_id=t) == [n, ds[0], ds[1], ds[2]]


async def test_day_moves_made_offline_land_the_local_order(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = _id()
    d0, d1, d2, d3 = (_id() for _ in range(4))
    r = await push(
        a,
        trip_change(t),
        *(change("days", x, {"trip_id": t, "position": i}) for i, x in enumerate((d0, d1, d2, d3))),
    )
    assert set(_statuses(r)) == {"applied"}, r.text
    # Move d0 one later, then d3 to the front: local [d3, d1, d0, d2].
    r = await push(
        a,
        change("days", d3, {"position": 0}, base=1),
        change("days", d1, {"position": 1}, base=1),
        change("days", d0, {"position": 2}, base=1),
        change("days", d2, {"position": 3}, base=1),
    )
    assert _statuses(r) == ["applied"] * 4, r.text
    assert _order(await pull(a), "days", trip_id=t) == [d3, d1, d0, d2]


async def test_foreign_edit_of_a_moved_stop_still_conflicts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _uid = await _two_user_trip(make_actor, db_session)
    p, d, s0, s1, s2 = _id(), _id(), _id(), _id(), _id()
    r = await push(
        a,
        place_change(p),
        change("days", d, {"trip_id": t}),
        *(
            change("stops", s, {"day_id": d, "place_id": p, "kind": "sight", "position": i})
            for i, s in enumerate((s0, s1, s2))
        ),
    )
    assert set(_statuses(r)) == {"applied"}, r.text
    r = await push(b, change("stops", s2, {"notes": "theirs"}, base=1))
    assert _statuses(r) == ["applied"], r.text
    # I moved s2 to the front (s0 and s1 shift): my move of s2 conflicts, the shifted stops follow.
    r = await push(
        a,
        change("stops", s2, {"position": 0}, base=1),
        change("stops", s0, {"position": 1}, base=1),
        change("stops", s1, {"position": 2}, base=1),
    )
    assert _statuses(r)[0] == "conflict", r.text
