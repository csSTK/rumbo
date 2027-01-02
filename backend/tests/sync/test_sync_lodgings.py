import uuid
from datetime import UTC, datetime, timedelta

from sqlalchemy import update

from rumbo.trips.models import Place
from tests.helpers.sync import _id, change, ids, invite, pull, push, trip_change, txn_since


async def _cached(db_session, name: str = "Hotel Lisboa") -> str:  # type: ignore[no-untyped-def]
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


def _lodging(id: str, trip: str, place: str, base: int | None = None, **data) -> dict:  # type: ignore[no-untyped-def,type-arg]
    return change("lodgings", id, {"trip_id": trip, "place_id": place, **data}, base)


async def _trip_with_days(a, db_session, n: int = 2):  # type: ignore[no-untyped-def]
    place = await _cached(db_session)
    t = _id()
    days = [_id() for _ in range(n)]
    r = await push(
        a,
        trip_change(t),
        *(change("days", d, {"trip_id": t, "position": i}) for i, d in enumerate(days)),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * (n + 1), r.text
    return t, place, days


def _day(body: dict, id: str) -> dict:  # type: ignore[type-arg]
    return next(d for d in body["days"] if d["id"] == id)


async def test_push_lodging_with_day_rows_and_pull(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, place, days = await _trip_with_days(a, db_session)
    lod = _id()
    r = await push(
        a,
        _lodging(lod, t, place, notes="Check in 15:00"),
        change("days", days[0], {"lodging_id": lod}, base=1),
        change("days", days[1], {"lodging_id": lod}, base=1),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 3, r.text
    body = await pull(a)
    row = next(x for x in body["lodgings"] if x["id"] == lod)
    assert (row["trip_id"], row["place_id"], row["notes"], row["booking_id"]) == (
        t,
        place,
        "Check in 15:00",
        None,
    )
    assert "day_ids" not in row
    assert {_day(body, d)["lodging_id"] for d in days} == {lod}
    assert place in ids(body["places"])


async def test_lodging_create_in_same_push_before_day_create(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, lod, d = _id(), _id(), _id()
    r = await push(
        a,
        change("days", d, {"trip_id": t, "lodging_id": lod}),
        _lodging(lod, t, place),
        trip_change(t),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 3, r.text
    assert _day(await pull(a), d)["lodging_id"] == lod


async def test_update_lodging_and_stale_conflict(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, place, days = await _trip_with_days(a, db_session, 1)
    lod = _id()
    await push(a, _lodging(lod, t, place), change("days", days[0], {"lodging_id": lod}, base=1))
    r = await push(a, change("lodgings", lod, {"notes": "Late arrival"}, base=1))
    res = r.json()["results"][0]
    assert res["status"] == "applied" and res["row"]["notes"] == "Late arrival", r.text
    assert res["row"]["version"] == 2
    r = await push(a, change("lodgings", lod, {"notes": "Other"}, base=1))
    res = r.json()["results"][0]
    assert res["status"] == "conflict" and res["row"]["notes"] == "Late arrival", r.text


async def test_lodging_booking_must_be_accommodation_of_this_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t, place, _ = await _trip_with_days(a, db_session, 1)
    train, hotel, lod = _id(), _id(), _id()
    await push(
        a,
        change("bookings", train, {"trip_id": t, "type": "train"}),
        change("bookings", hotel, {"trip_id": t, "type": "accommodation"}),
    )
    bad = (await push(a, _lodging(lod, t, place, booking_id=train))).json()["results"][0]
    assert bad["status"] == "rejected" and bad["code"] == "invalid", bad
    ok = (await push(a, _lodging(lod, t, place, booking_id=hotel))).json()["results"][0]
    assert ok["status"] == "applied" and ok["row"]["booking_id"] == hotel, ok
    other_t = _id()
    await push(a, trip_change(other_t))
    foreign_bk = _id()
    await push(a, change("bookings", foreign_bk, {"trip_id": other_t, "type": "campsite"}))
    bad = (await push(a, _lodging(_id(), t, place, booking_id=foreign_bk))).json()["results"][0]
    assert bad["status"] == "rejected", bad


async def test_lodging_place_must_be_usable(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, _, _ = await _trip_with_days(a, db_session, 1)
    res = (await push(a, _lodging(_id(), t, _id()))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res


async def test_delete_lodging_detaches_days_and_tombstones(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, place, days = await _trip_with_days(a, db_session, 1)
    lod = _id()
    await push(a, _lodging(lod, t, place), change("days", days[0], {"lodging_id": lod}, base=1))
    since = await txn_since(db_session)
    r = await push(a, change("lodgings", lod, base=1, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
    body = await pull(a, since=since)
    row = next(x for x in body["lodgings"] if x["id"] == lod)
    assert row["deleted_at"] is not None
    day = _day(body, days[0])
    assert day["lodging_id"] is None and day["version"] == 3
    stale = (await push(a, change("lodgings", lod, base=1, deleted=True))).json()["results"][0]
    assert stale["status"] == "applied"  # already deleted: idempotent


async def test_viewer_cannot_push_lodging_or_day_lodging(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    v = await make_actor("v@example.com")
    t, place, days = await _trip_with_days(a, db_session, 1)
    lod = _id()
    await push(a, _lodging(lod, t, place), change("days", days[0], {"lodging_id": lod}, base=1))
    await invite(a, t, "v@example.com", "viewer")
    results = (
        await push(
            v,
            _lodging(_id(), t, place),
            change("lodgings", lod, {"notes": "x"}, base=1),
            change("lodgings", lod, base=1, deleted=True),
            change("days", days[0], {"lodging_id": None}, base=2),
        )
    ).json()["results"]
    assert [x["status"] for x in results] == ["rejected"] * 4, results
    body = await pull(v)
    assert lod in ids(body["lodgings"]) and _day(body, days[0])["lodging_id"] == lod


async def test_day_pointing_at_a_foreign_lodging_is_rejected(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    t, place, days = await _trip_with_days(a, db_session, 1)
    lod = _id()
    await push(a, _lodging(lod, t, place), change("days", days[0], {"lodging_id": lod}, base=1))
    mine, my_day, my_new = _id(), _id(), _id()
    await push(b, trip_change(mine), change("days", my_day, {"trip_id": mine}))
    created = (await push(b, change("days", my_new, {"trip_id": mine, "lodging_id": lod}))).json()[
        "results"
    ][0]
    updated = (await push(b, change("days", my_day, {"lodging_id": lod}, base=1))).json()[
        "results"
    ][0]
    for res in (created, updated):
        assert res["status"] == "rejected" and res["code"] == "invalid", res
    body = await pull(b)
    assert _day(body, my_day)["lodging_id"] is None and my_new not in ids(body["days"])
    # The caller's own lodging in another trip is foreign to this day's trip as well.
    other, l2, new2 = _id(), _id(), _id()
    r = await push(b, trip_change(other), _lodging(l2, other, await _cached(db_session)))
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 2, r.text
    created = (await push(b, change("days", new2, {"trip_id": mine, "lodging_id": l2}))).json()[
        "results"
    ][0]
    updated = (await push(b, change("days", my_day, {"lodging_id": l2}, base=1))).json()["results"][
        0
    ]
    for res in (created, updated):
        assert res["status"] == "rejected" and res["code"] == "invalid", res
    body = await pull(b)
    assert _day(body, my_day)["lodging_id"] is None and new2 not in ids(body["days"])


async def test_day_pointing_at_a_deleted_lodging_is_stored_with_null(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t, place, days = await _trip_with_days(a, db_session, 2)
    lod = _id()
    await push(a, _lodging(lod, t, place), change("days", days[0], {"lodging_id": lod}, base=1))
    await push(a, change("lodgings", lod, base=1, deleted=True))
    updated = (await push(a, change("days", days[1], {"lodging_id": lod}, base=1))).json()[
        "results"
    ][0]
    assert updated["status"] == "applied" and updated["row"]["lodging_id"] is None, updated
    new_day = _id()
    created = (await push(a, change("days", new_day, {"trip_id": t, "lodging_id": lod}))).json()[
        "results"
    ][0]
    assert created["status"] == "applied" and created["row"]["lodging_id"] is None, created


async def test_moving_the_last_day_away_soft_deletes_the_lodging(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t, place, days = await _trip_with_days(a, db_session, 2)
    keep, gone = _id(), _id()
    await push(
        a,
        _lodging(keep, t, place),
        _lodging(gone, t, place),
        change("days", days[0], {"lodging_id": keep}, base=1),
        change("days", days[1], {"lodging_id": gone}, base=1),
    )
    # Moving day 1 from `keep` to `gone` leaves `keep` empty; `gone` keeps a live day.
    r = await push(a, change("days", days[0], {"lodging_id": gone}, base=2))
    assert r.json()["results"][0]["status"] == "applied", r.text
    body = await pull(a)
    by_id = {x["id"]: x for x in body["lodgings"]}
    assert by_id[keep]["deleted_at"] is not None
    assert by_id[gone]["deleted_at"] is None


async def test_deleting_the_last_day_soft_deletes_the_lodging(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, place, days = await _trip_with_days(a, db_session, 1)
    lod = _id()
    await push(a, _lodging(lod, t, place), change("days", days[0], {"lodging_id": lod}, base=1))
    r = await push(a, change("days", days[0], base=2, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
    row = next(x for x in (await pull(a))["lodgings"] if x["id"] == lod)
    assert row["deleted_at"] is not None


async def test_lodgings_of_foreign_trips_are_not_pulled(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    t, place, _ = await _trip_with_days(a, db_session, 1)
    lod = _id()
    await push(a, _lodging(lod, t, place))
    assert (await pull(b))["lodgings"] == []
    assert place not in ids((await pull(b))["places"])


async def test_lodging_update_with_day_ids_or_replace_is_rejected(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t, place, days = await _trip_with_days(a, db_session, 1)
    lod = _id()
    await push(a, _lodging(lod, t, place), change("days", days[0], {"lodging_id": lod}, base=1))
    for extra in ({"day_ids": days}, {"replace": True}):
        res = (await push(a, change("lodgings", lod, {"notes": "n", **extra}, base=1))).json()[
            "results"
        ][0]
        assert res["status"] == "rejected" and res["code"] == "invalid", res
    row = next(x for x in (await pull(a))["lodgings"] if x["id"] == lod)
    assert row["version"] == 1 and row["notes"] is None


async def test_incremental_pull_returns_an_old_place_once_a_lodging_uses_it(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t, _, _ = await _trip_with_days(a, db_session, 1)
    old = await _cached(db_session, "Old hotel")
    await db_session.execute(
        update(Place)
        .where(Place.id == uuid.UUID(old))
        .values(updated_at=datetime.now(UTC) - timedelta(days=30))
    )
    await db_session.commit()
    first = await pull(a)
    assert old not in ids(first["places"])
    r = await push(a, _lodging(_id(), t, old))
    assert r.json()["results"][0]["status"] == "applied", r.text
    assert old in ids((await pull(a, since=await txn_since(db_session)))["places"])


async def test_sync_soft_delete_of_a_linked_booking_clears_the_lodging_link(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t, place, days = await _trip_with_days(a, db_session)
    b, lod = _id(), _id()
    r = await push(a, change("bookings", b, {"trip_id": t, "type": "accommodation"}, None))
    assert r.json()["results"][0]["status"] == "applied", r.text
    r = await push(a, _lodging(lod, t, place, booking_id=b))
    assert r.json()["results"][0]["status"] == "applied", r.text
    r = await push(a, change("bookings", b, {}, 1, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
    got = [x for x in (await pull(a))["lodgings"] if x["id"] == lod]
    assert got[0]["booking_id"] is None and got[0]["version"] == 2


async def test_retried_day_create_after_the_lodging_was_deleted_is_applied(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t, place, days = await _trip_with_days(a, db_session, 1)
    lod = _id()
    await push(a, _lodging(lod, t, place), change("days", days[0], {"lodging_id": lod}, base=1))
    new_day = _id()
    create = change("days", new_day, {"trip_id": t, "position": 1, "lodging_id": lod})
    first = (await push(a, create)).json()["results"][0]
    assert first["status"] == "applied", first
    await push(a, change("lodgings", lod, base=1, deleted=True))
    retry = (await push(a, create)).json()["results"][0]
    assert retry["status"] == "applied", retry
    assert retry["row"]["lodging_id"] is None


async def test_day_create_with_lodging_is_one_transaction(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, place, days = await _trip_with_days(a, db_session, 2)
    lod = _id()
    await push(a, _lodging(lod, t, place), change("days", days[0], {"lodging_id": lod}, base=1))
    new_day = _id()
    # Appended after an unrelated day, the lodging's days would not be consecutive: rejected.
    r = (
        await push(a, change("days", new_day, {"trip_id": t, "position": 2, "lodging_id": lod}))
    ).json()["results"][0]
    assert r["status"] == "rejected", r
    assert new_day not in ids((await pull(a))["days"]), "a rejected create left a day behind"


async def _five_nights_at_one_lodging(a, db_session):  # type: ignore[no-untyped-def]
    t, place, days = await _trip_with_days(a, db_session, 5)
    hotel = _id()
    r = await push(
        a,
        _lodging(hotel, t, place, notes="n"),
        *(change("days", d, {"lodging_id": hotel}, base=1) for d in days),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 6, r.text
    return t, place, days, hotel


async def test_taking_a_middle_night_replays_as_the_device_queues_it(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """The outbox of `writeAddLodging` for one middle night (features/trips/local.ts): the
    camp and the fresh row for the later nights first, then the day changes farthest first."""
    a = await make_actor("a@example.com")
    t, place, days, hotel = await _five_nights_at_one_lodging(a, db_session)
    camp, rest = _id(), _id()
    r = await push(
        a,
        _lodging(camp, t, place),
        _lodging(rest, t, place, notes="n", booking_id=None),
        change("days", days[4], {"lodging_id": rest}, base=2),
        change("days", days[3], {"lodging_id": rest}, base=2),
        change("days", days[2], {"lodging_id": camp}, base=2),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 5, r.text
    body = await pull(a)
    assert [_day(body, d)["lodging_id"] for d in days] == [hotel, hotel, camp, rest, rest]
    live = {x["id"] for x in body["lodgings"] if x["deleted_at"] is None}
    assert {hotel, camp, rest} <= live
    # No lodging is left without days.
    used = {_day(body, d)["lodging_id"] for d in days}
    assert live == used


async def test_taking_a_middle_night_nearest_first_is_refused(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """Why the device sends the farthest day first: the nearest-first order leaves the old lodging
    with nights 1, 2, 4 and 5 at the second step."""
    a = await make_actor("a@example.com")
    t, place, days, _ = await _five_nights_at_one_lodging(a, db_session)
    camp = _id()
    r = await push(
        a, _lodging(camp, t, place), change("days", days[2], {"lodging_id": camp}, base=2)
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied", "rejected"], r.text
