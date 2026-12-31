"""'Move earlier / Move later' across the edge of a multi-night lodging, replayed over sync: the
device queues a fresh lodging row and the day's `lodging_id` (pushed first, on its own) and then the
day positions; an older client sends the positions only and the server splits the lodging itself.
Either way nothing is refused and the positions end where the device put them."""

import uuid

from rumbo.trips.models import Place
from tests.helpers.sync import _id, change, pull, push, trip_change


async def _seed(a, db_session):  # type: ignore[no-untyped-def]
    place = Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    t, lod, days = _id(), _id(), [_id() for _ in range(4)]
    r = await push(
        a,
        trip_change(t, start_date="2027-05-01", end_date="2027-05-04"),
        change("lodgings", lod, {"trip_id": t, "place_id": str(place.id)}),
        *(
            change(
                "days",
                d,
                {"trip_id": t, "position": i, **({"lodging_id": lod} if i < 3 else {})},
            )
            for i, d in enumerate(days)
        ),
    )
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    versions = {x["id"]: x["version"] for x in (await pull(a))["days"]}
    return t, str(place.id), lod, days, versions


def _layout(body, days):  # type: ignore[no-untyped-def]
    rows = {r["id"]: r for r in body["days"]}
    ordered = sorted(days, key=lambda d: rows[d]["position"])
    seen: dict[str, int] = {}
    return [
        ordered,
        [
            None
            if rows[d]["lodging_id"] is None
            else seen.setdefault(rows[d]["lodging_id"], len(seen))
            for d in ordered
        ],
    ]


async def test_device_split_then_position_is_accepted(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, place, lod, days, v = await _seed(a, db_session)
    fresh = _id()
    # writeMoveDay(d1 -> 3): a fresh lodging for the moved night, which goes out with its position.
    r2 = await push(
        a,
        change("lodgings", fresh, {"trip_id": t, "place_id": place, "booking_id": None}),
        change("days", days[2], {"position": 1}, v[days[2]]),
        change("days", days[3], {"position": 2}, v[days[3]]),
        change("days", days[1], {"position": 3, "lodging_id": fresh}, v[days[1]]),
    )
    assert {x["status"] for x in r2.json()["results"]} == {"applied"}, r2.text
    order, layout = _layout(await pull(a), days)
    assert order == [days[0], days[2], days[3], days[1]]
    assert layout == [0, 0, None, 1]
    live = [x for x in (await pull(a))["lodgings"] if x["deleted_at"] is None]
    assert fresh in {x["id"] for x in live}
    assert len(live) == 2


async def test_position_only_push_splits_the_lodging_on_the_server(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, place, lod, days, v = await _seed(a, db_session)
    r = await push(a, change("days", days[1], {"position": 3}, v[days[1]]))
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    body = await pull(a)
    order, layout = _layout(body, days)
    assert order == [days[0], days[2], days[3], days[1]]
    assert layout == [0, 0, None, 1]
    assert len([x for x in body["lodgings"] if x["deleted_at"] is None]) == 2
