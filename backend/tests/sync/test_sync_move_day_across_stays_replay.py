"""A day moved across a stay boundary, replayed as the device queues it: both stays' nights, the
renumbered neighbours' positions and the moved day's position together with its new `stay_id`.
The real server accepts it in order and ends with contiguous stays and matching nights."""

import uuid

from rumbo.trips.models import Place
from tests.helpers.sync import _id, change, pull, push, trip_change


async def _seed(a, db_session, stay_days):  # type: ignore[no-untyped-def]
    place = Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    t = _id()
    stays = [_id() for _ in stay_days]
    days = [(_id(), s) for s, n in zip(stays, stay_days, strict=True) for _ in range(n)]
    r = await push(
        a,
        trip_change(t, start_date="2027-05-01", end_date=f"2027-05-0{len(days)}"),
        *(
            change(
                "stays",
                s,
                {"trip_id": t, "place_id": str(place.id), "nights": n, "position": i},
            )
            for i, (s, n) in enumerate(zip(stays, stay_days, strict=True))
        ),
        *(
            change("days", d, {"trip_id": t, "position": i, "stay_id": s})
            for i, (d, s) in enumerate(days)
        ),
    )
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    body = await pull(a)
    return (
        stays,
        [d for d, _ in days],
        {x["id"]: x["version"] for x in body["days"]},
        {x["id"]: x["version"] for x in body["stays"]},
    )


def _state(body, days):  # type: ignore[no-untyped-def]
    rows = {r["id"]: r for r in body["days"]}
    ordered = sorted(days, key=lambda d: rows[d]["position"])
    live = {s["id"]: s for s in body["stays"] if s["deleted_at"] is None}
    return ordered, [rows[d]["stay_id"] for d in ordered], {k: v["nights"] for k, v in live.items()}


async def test_boundary_move_replay_is_accepted_and_keeps_stays_contiguous(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    (porto, lisbon), days, dv, sv = await _seed(a, db_session, [2, 2])
    r = await push(
        a,
        change("stays", porto, {"nights": 1}, sv[porto]),
        change("stays", lisbon, {"nights": 3}, sv[lisbon]),
        change("days", days[2], {"position": 1}, dv[days[2]]),
        change("days", days[1], {"position": 2, "stay_id": lisbon}, dv[days[1]]),
    )
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    ordered, layout, nights = _state(await pull(a), days)
    assert ordered == [days[0], days[2], days[1], days[3]]
    assert layout == [porto, lisbon, lisbon, lisbon]
    assert nights == {porto: 1, lisbon: 3}


async def test_emptied_stay_replay_in_device_order_deletes_the_stay_in_a_later_round(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """Round 1: stays first (nights), then days by ascending position, the moved day last with its
    new stay_id. The stay delete waits for it (`after`): a second push, idempotent."""
    a = await make_actor("a@example.com")
    (porto, lisbon), days, dv, sv = await _seed(a, db_session, [1, 2])
    r = await push(
        a,
        change("stays", lisbon, {"nights": 3}, sv[lisbon]),
        change("days", days[1], {"position": 0}, dv[days[1]]),
        change("days", days[0], {"position": 1, "stay_id": lisbon}, dv[days[0]]),
    )
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    r = await push(a, change("stays", porto, {}, sv[porto], deleted=True))
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    body = await pull(a)
    ordered, layout, nights = _state(body, days)
    assert ordered == [days[1], days[0], days[2]]
    assert layout == [lisbon] * 3
    assert nights == {lisbon: 3}
    assert [s["position"] for s in body["stays"] if s["deleted_at"] is None] == [0]


async def test_stay_moves_with_its_only_day_in_device_order(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    """Stays first (renumbered positions), then days ascending; no stay changes."""
    a = await make_actor("a@example.com")
    (porto, lisbon, faro), days, dv, sv = await _seed(a, db_session, [1, 2, 1])
    r = await push(
        a,
        change("stays", lisbon, {"position": 0}, sv[lisbon]),
        change("stays", faro, {"position": 1}, sv[faro]),
        change("stays", porto, {"position": 2}, sv[porto]),
        change("days", days[1], {"position": 0}, dv[days[1]]),
        change("days", days[2], {"position": 1}, dv[days[2]]),
        change("days", days[3], {"position": 2}, dv[days[3]]),
        change("days", days[0], {"position": 3}, dv[days[0]]),
    )
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    body = await pull(a)
    ordered, layout, nights = _state(body, days)
    assert ordered == [days[1], days[2], days[3], days[0]]
    assert layout == [lisbon, lisbon, faro, porto]
    assert nights == {porto: 1, lisbon: 2, faro: 1}
    live = sorted(
        (s for s in body["stays"] if s["deleted_at"] is None), key=lambda s: s["position"]
    )
    assert [s["id"] for s in live] == [lisbon, faro, porto]
