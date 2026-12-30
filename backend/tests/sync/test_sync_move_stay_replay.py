"""Moving a stay whose nights carry a multi-night lodging, replayed like writeMoveStay's outbox push
(the moved stay with `move_days`, then the other positions, every base version from the last pull):
the days follow the stay in one step, nothing is refused and the lodgings stay whole."""

import uuid

from rumbo.trips.models import Place
from tests.helpers.sync import _id, change, pull, push, trip_change


async def _place(db_session) -> str:  # type: ignore[no-untyped-def]
    place = Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    return str(place.id)


async def _seed(a, db_session, count: int, lodged: set[int]):  # type: ignore[no-untyped-def]
    """`count` stays of 2 nights; those whose index is in `lodged` have one lodging over both."""
    place = await _place(db_session)
    t = _id()
    stays = [_id() for _ in range(count)]
    days = [[_id(), _id()] for _ in range(count)]
    lodgings = {i: _id() for i in lodged}
    r = await push(
        a,
        trip_change(t, start_date="2027-05-01", end_date=f"2027-05-0{count * 2}"),
        *(
            change("stays", s, {"trip_id": t, "place_id": place, "nights": 2, "position": i})
            for i, s in enumerate(stays)
        ),
        *(change("lodgings", lod, {"trip_id": t, "place_id": place}) for lod in lodgings.values()),
        *(
            change(
                "days",
                d,
                {
                    "trip_id": t,
                    "stay_id": stays[i],
                    "position": 2 * i + j,
                    **({"lodging_id": lodgings[i]} if i in lodgings else {}),
                },
            )
            for i, pair in enumerate(days)
            for j, d in enumerate(pair)
        ),
    )
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    return t, stays, days, lodgings


async def _move(a, stays, days, moved: int, to: int) -> list[str]:  # type: ignore[no-untyped-def]
    """Pushes what the client queues for moving stays[moved] to `to`; returns the statuses."""
    body = await pull(a)
    v = {r["id"]: r["version"] for k in ("stays", "days") for r in body[k]}
    order = [s for i, s in enumerate(stays) if i != moved]
    order.insert(to, stays[moved])
    final = [d for s in order for d in days[stays.index(s)]]
    # The moved stay goes out alone; its siblings and the day positions wait for it.
    first = await push(
        a, change("stays", stays[moved], {"position": to, "move_days": True}, v[stays[moved]])
    )
    r = await push(
        a,
        *(
            change("stays", s, {"position": i}, v[s])
            for i, s in enumerate(order)
            if s != stays[moved]
        ),
        *(change("days", d, {"position": i}, v[d]) for i, d in enumerate(final)),
    )
    return [x["status"] for res in (first, r) for x in res.json()["results"]]


def _live(body: dict, table: str) -> list[dict]:  # type: ignore[type-arg]
    return sorted((r for r in body[table] if r["deleted_at"] is None), key=lambda r: r["position"])


async def _assert_moved(a, stays, days, lodgings, moved: int, to: int) -> None:  # type: ignore[no-untyped-def]
    statuses = await _move(a, stays, days, moved, to)
    assert set(statuses) == {"applied"}, statuses
    order = [s for i, s in enumerate(stays) if i != moved]
    order.insert(to, stays[moved])
    body = await pull(a)
    assert [s["id"] for s in _live(body, "stays")] == order
    live = _live(body, "days")
    assert [d["id"] for d in live] == [d for s in order for d in days[stays.index(s)]]
    assert [d["position"] for d in live] == list(range(len(live)))
    for i, pair in enumerate(days):
        by_id = {d["id"]: d for d in live}
        want = lodgings.get(i)
        assert [by_id[d]["lodging_id"] for d in pair] == [want, want]


async def test_moving_a_stay_up_with_both_stays_lodged_applies_everything(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, stays, days, lodgings = await _seed(a, db_session, 2, {0, 1})
    await _assert_moved(a, stays, days, lodgings, 1, 0)


async def test_moving_a_stay_down_with_both_stays_lodged_applies_everything(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, stays, days, lodgings = await _seed(a, db_session, 2, {0, 1})
    await _assert_moved(a, stays, days, lodgings, 0, 1)


async def test_moving_the_only_lodged_stay_keeps_the_stays_uninterleaved(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, stays, days, lodgings = await _seed(a, db_session, 2, {1})
    await _assert_moved(a, stays, days, lodgings, 1, 0)


async def test_moving_the_first_of_three_lodged_stays_to_the_end(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, stays, days, lodgings = await _seed(a, db_session, 3, {0, 1, 2})
    await _assert_moved(a, stays, days, lodgings, 0, 2)


async def test_moving_the_last_of_three_lodged_stays_to_the_middle(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, stays, days, lodgings = await _seed(a, db_session, 3, {0, 1, 2})
    await _assert_moved(a, stays, days, lodgings, 2, 1)


async def test_a_refused_stay_move_leaves_stays_and_days_in_matching_order(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _, stays, days, lodgings = await _seed(a, db_session, 2, {0, 1})
    body = await pull(a)
    v = {r["id"]: r["version"] for r in body["stays"]}
    # Another edit of the stay bumps its version, so the client's move arrives on a stale base.
    r = await push(a, change("stays", stays[1], {"nights": 2, "notes": "x"}, v[stays[1]]))
    assert {x["status"] for x in r.json()["results"]} == {"applied"}
    r = await push(a, change("stays", stays[1], {"position": 0}, v[stays[1]]))
    assert [x["status"] for x in r.json()["results"]] == ["conflict"]
    body = await pull(a)
    assert [s["id"] for s in _live(body, "stays")] == stays
    assert [d["id"] for d in _live(body, "days")] == [d for pair in days for d in pair]


async def test_a_shift_only_stay_position_change_does_not_move_days(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    place = await _place(db_session)
    t, sa, sb, sc = _id(), _id(), _id(), _id()
    a1, a2, x, b1, b2 = (_id() for _ in range(5))
    stay_of = {a1: sa, a2: sa, x: None, b1: sb, b2: sb}
    r = await push(
        a,
        trip_change(t, start_date="2027-05-01", end_date="2027-05-05"),
        change("stays", sa, {"trip_id": t, "place_id": place, "nights": 2, "position": 0}),
        change("stays", sb, {"trip_id": t, "place_id": place, "nights": 2, "position": 1}),
        *(
            change("days", d, {"trip_id": t, "stay_id": s, "position": i})
            for i, (d, s) in enumerate(stay_of.items())
        ),
    )
    assert {x_["status"] for x_ in r.json()["results"]} == {"applied"}, r.text
    body = await pull(a)
    v = {r_["id"]: r_["version"] for r_ in body["stays"]}
    # A new stay goes in front (the server shifts the others), then the client writes the shifts.
    r = await push(
        a,
        change("stays", sc, {"trip_id": t, "place_id": place, "nights": 1, "position": 0}),
        change("stays", sa, {"position": 1}, v[sa]),
        change("stays", sb, {"position": 2}, v[sb]),
    )
    assert {x_["status"] for x_ in r.json()["results"]} == {"applied"}, r.text
    body = await pull(a)
    assert [s["id"] for s in _live(body, "stays")] == [sc, sa, sb]
    assert [d["id"] for d in _live(body, "days")] == [a1, a2, x, b1, b2]
