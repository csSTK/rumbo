"""REST day move across a stay boundary: the moved day joins the neighbouring stay (one stay loses
a night, the other gains one) and every stay keeps one contiguous block of days."""

from tests.helpers.trips import _days, _trip
from tests.trips.stay_helpers import _cached, _layout, _stay, _stays


async def _porto_lisbon(make_actor, db_session):  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-04")
    place = await _cached(db_session)
    porto = await _stay(a, t, place, 2)
    lisbon = await _stay(a, t, place, 2)
    return a, t, porto["id"], lisbon["id"], await _days(a, t)


async def test_moving_a_day_later_across_the_boundary_joins_the_next_stay(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, porto, lisbon, days = await _porto_lisbon(make_actor, db_session)
    r = await a.patch(f"/api/trips/{t}/days/{days[1]['id']}", {"position": 2})
    assert r.status_code == 200, r.text
    after = await _days(a, t)
    assert [d["id"] for d in after] == [days[0]["id"], days[2]["id"], days[1]["id"], days[3]["id"]]
    assert _layout(after) == [porto, lisbon, lisbon, lisbon]
    assert {s["id"]: s["nights"] for s in await _stays(a, t)} == {porto: 1, lisbon: 3}


async def test_moving_a_day_to_the_far_end_joins_the_stay_before_it(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, porto, lisbon, days = await _porto_lisbon(make_actor, db_session)
    r = await a.patch(f"/api/trips/{t}/days/{days[0]['id']}", {"position": 3})
    assert r.status_code == 200, r.text
    assert _layout(await _days(a, t)) == [porto, lisbon, lisbon, lisbon]
    assert {s["id"]: s["nights"] for s in await _stays(a, t)} == {porto: 1, lisbon: 3}


async def test_a_move_inside_its_own_stay_or_along_the_boundary_changes_no_stay(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, porto, lisbon, days = await _porto_lisbon(make_actor, db_session)
    assert (
        await a.patch(f"/api/trips/{t}/days/{days[0]['id']}", {"position": 1})
    ).status_code == 200
    assert (
        await a.patch(f"/api/trips/{t}/days/{days[3]['id']}", {"position": 2})
    ).status_code == 200
    assert _layout(await _days(a, t)) == [porto, porto, lisbon, lisbon]
    assert {s["id"]: s["nights"] for s in await _stays(a, t)} == {porto: 2, lisbon: 2}


async def test_the_only_day_of_a_stay_moved_into_another_stay_removes_the_emptied_stay(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-03")
    place = await _cached(db_session)
    await _stay(a, t, place, 1)
    lisbon = (await _stay(a, t, place, 2))["id"]
    days = await _days(a, t)
    r = await a.patch(f"/api/trips/{t}/days/{days[0]['id']}", {"position": 1})
    assert r.status_code == 200, r.text
    assert _layout(await _days(a, t)) == [lisbon] * 3
    assert [(s["id"], s["nights"]) for s in await _stays(a, t)] == [(lisbon, 3)]


async def test_the_only_day_of_a_stay_moved_past_a_stay_moves_the_stay_with_it(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-04")
    place = await _cached(db_session)
    porto = (await _stay(a, t, place, 1))["id"]
    lisbon = (await _stay(a, t, place, 2))["id"]
    faro = (await _stay(a, t, place, 1))["id"]
    days = await _days(a, t)
    r = await a.patch(f"/api/trips/{t}/days/{days[0]['id']}", {"position": 3})
    assert r.status_code == 200, r.text
    assert _layout(await _days(a, t)) == [lisbon, lisbon, faro, porto]
    assert [s["id"] for s in await _stays(a, t)] == [lisbon, faro, porto]


async def test_a_stayless_day_dropped_into_a_stay_joins_it(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _cached(db_session)
    s = (await _stay(a, t, place, 3))["id"]
    d = (await a.post(f"/api/trips/{t}/days", {})).json()
    r = await a.patch(f"/api/trips/{t}/days/{d['id']}", {"position": 1})
    assert r.status_code == 200, r.text
    assert _layout(await _days(a, t)) == [s] * 4
    assert (await _stays(a, t))[0]["nights"] == 4


async def test_a_day_dropped_where_no_stay_surrounds_it_leaves_its_stay(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _cached(db_session)
    free = (await a.post(f"/api/trips/{t}/days", {})).json()
    s = (await _stay(a, t, place, 2))["id"]
    days = await _days(a, t)
    assert _layout(days) == [None, s, s]
    r = await a.patch(f"/api/trips/{t}/days/{days[1]['id']}", {"position": 0})
    assert r.status_code == 200, r.text
    after = await _days(a, t)
    assert [d["id"] for d in after][:2] == [days[1]["id"], free["id"]]
    assert _layout(after) == [None, None, s]
    assert [(x["id"], x["nights"]) for x in await _stays(a, t)] == [(s, 1)]
