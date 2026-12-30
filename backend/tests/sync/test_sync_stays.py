import uuid
from datetime import UTC, datetime

from rumbo.trips.models import Place, Stay
from tests.helpers.sync import _id, change, ids, pull, push, trip_change


async def _cached(db_session) -> str:  # type: ignore[no-untyped-def]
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


def _stay_change(id: str, trip: str, place: str, base: int | None = None, **data) -> dict:  # type: ignore[no-untyped-def,type-arg]
    return change("stays", id, {"trip_id": trip, "place_id": place, "nights": 2, **data}, base)


def _live_days(body: dict, trip: str) -> list[dict]:  # type: ignore[type-arg]
    return [d for d in body["days"] if d["trip_id"] == trip and d["deleted_at"] is None]


async def test_push_stay_creates_no_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, s = _id(), _id()
    r = await push(
        a, trip_change(t, start_date="2027-05-01", end_date="2027-05-01"), _stay_change(s, t, place)
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 2, r.text
    body = await pull(a)
    stay = next(x for x in body["stays"] if x["id"] == s)
    assert (stay["trip_id"], stay["place_id"], stay["nights"], stay["position"]) == (t, place, 2, 0)
    assert place in ids(body["places"])
    assert _live_days(body, t) == []
    assert next(x for x in body["trips"] if x["id"] == t)["end_date"] == "2027-05-01"


async def test_push_stay_with_its_day_rows(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, s = _id(), _id()
    d = [_id() for _ in range(2)]
    r = await push(
        a,
        trip_change(t),
        _stay_change(s, t, place),
        *(change("days", x, {"trip_id": t, "stay_id": s, "position": i}) for i, x in enumerate(d)),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 4, r.text
    days = _live_days(await pull(a), t)
    assert [x["id"] for x in sorted(days, key=lambda x: x["position"])] == d
    assert {x["stay_id"] for x in days} == {s}


async def test_update_nights_only_changes_the_row_and_stale_conflicts(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, s, d = _id(), _id(), _id()
    await push(
        a,
        trip_change(t),
        _stay_change(s, t, place),
        change("days", d, {"trip_id": t, "stay_id": s}),
    )
    r = await push(a, change("stays", s, {"nights": 3}, base=1))
    res = r.json()["results"][0]
    assert res["status"] == "applied" and res["row"]["nights"] == 3, r.text
    assert len(_live_days(await pull(a), t)) == 1
    r = await push(a, change("stays", s, {"nights": 5}, base=1))
    res = r.json()["results"][0]
    assert res["status"] == "conflict" and res["row"]["nights"] == 3, r.text


async def test_day_stay_id_over_sync(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, t2, s, foreign, d = _id(), _id(), _id(), _id(), _id()
    r = await push(
        a,
        trip_change(t),
        trip_change(t2),
        _stay_change(s, t, place, nights=1),
        _stay_change(foreign, t2, place, nights=1),
        change("days", d, {"trip_id": t, "stay_id": s}),
        change("days", _id(), {"trip_id": t, "stay_id": foreign}),
    )
    statuses = [x["status"] for x in r.json()["results"]]
    assert statuses == ["applied"] * 5 + ["rejected"], r.text
    row = next(x for x in (await pull(a))["days"] if x["id"] == d)
    assert row["stay_id"] == s
    r = await push(a, change("days", d, {"stay_id": None}, base=row["version"]))
    assert r.json()["results"][0]["row"]["stay_id"] is None, r.text


async def test_delete_stay_over_sync_keeps_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, s = _id(), _id()
    await push(
        a,
        trip_change(t),
        _stay_change(s, t, place),
        *(change("days", _id(), {"trip_id": t, "stay_id": s, "position": i}) for i in range(2)),
    )
    r = await push(a, change("stays", s, base=1, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
    body = await pull(a)
    assert next(x for x in body["stays"] if x["id"] == s)["deleted_at"] is not None
    days = [d for d in body["days"] if d["trip_id"] == t and d["deleted_at"] is None]
    assert len(days) == 2 and all(d["stay_id"] is None for d in days)


async def test_viewer_cannot_write_stays_and_foreign_place_rejected(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    v = await make_actor("v@example.com")
    place = await _cached(db_session)
    t = _id()
    await push(a, trip_change(t))
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    r = await push(v, _stay_change(_id(), t, place))
    assert r.json()["results"][0]["status"] == "rejected"
    r = await push(a, _stay_change(_id(), t, str(uuid.uuid4())))
    assert r.json()["results"][0]["status"] == "rejected"


async def test_delete_stay_over_sync_leaves_end_date(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, s = _id(), _id()
    await push(
        a,
        trip_change(t, start_date="2027-05-01", end_date="2027-05-05"),
        _stay_change(s, t, place),
    )
    r = await push(a, change("stays", s, base=1, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
    trip = next(x for x in (await pull(a))["trips"] if x["id"] == t)
    assert (trip["start_date"], trip["end_date"]) == ("2027-05-01", "2027-05-05")


async def test_delete_day_over_sync_lowers_nights_and_deletes_an_emptied_stay(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, s1, s2, d1, d2, d3 = _id(), _id(), _id(), _id(), _id(), _id()
    await push(
        a,
        trip_change(t),
        _stay_change(s1, t, place, nights=1, position=0),
        _stay_change(s2, t, place, nights=2, position=1),
        change("days", d1, {"trip_id": t, "stay_id": s1, "position": 0}),
        change("days", d2, {"trip_id": t, "stay_id": s2, "position": 1}),
        change("days", d3, {"trip_id": t, "stay_id": s2, "position": 2}),
    )
    r = await push(a, change("days", d3, base=1, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
    stays = {x["id"]: x for x in (await pull(a))["stays"]}
    assert stays[s2]["nights"] == 1 and stays[s2]["deleted_at"] is None
    r = await push(a, change("days", d1, base=1, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
    stays = {x["id"]: x for x in (await pull(a))["stays"]}
    assert stays[s1]["deleted_at"] is not None
    assert stays[s2]["deleted_at"] is None and stays[s2]["position"] == 0


async def test_day_update_over_sync_accepts_unchanged_stay_id_of_a_deleted_stay(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, s, d = _id(), _id(), _id()
    await push(
        a,
        trip_change(t),
        _stay_change(s, t, place, nights=1),
        change("days", d, {"trip_id": t, "stay_id": s}),
    )
    stay = await db_session.get(Stay, uuid.UUID(s))
    assert stay is not None
    stay.deleted_at = datetime.now(UTC)
    await db_session.commit()
    r = await push(a, change("days", d, {"stay_id": s, "title": "Renamed"}, base=1))
    res = r.json()["results"][0]
    assert res["status"] == "applied", r.text
    assert res["row"]["title"] == "Renamed" and res["row"]["stay_id"] == s, r.text


async def test_day_stay_change_over_sync_adjusts_both_stays_nights(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, s1, s2, d1, d2, d3 = _id(), _id(), _id(), _id(), _id(), _id()
    await push(
        a,
        trip_change(t),
        _stay_change(s1, t, place, nights=1, position=0),
        _stay_change(s2, t, place, nights=2, position=1),
        change("days", d1, {"trip_id": t, "stay_id": s1, "position": 0}),
        change("days", d2, {"trip_id": t, "stay_id": s2, "position": 1}),
        change("days", d3, {"trip_id": t, "stay_id": s2, "position": 2}),
    )
    r = await push(a, change("days", d3, {"stay_id": s1}, base=1))
    assert r.json()["results"][0]["status"] == "applied", r.text
    stays = {x["id"]: x for x in (await pull(a))["stays"]}
    assert stays[s1]["nights"] == 2 and stays[s2]["nights"] == 1
    r = await push(a, change("days", d1, {"stay_id": s2}, base=1))
    assert r.json()["results"][0]["status"] == "applied", r.text
    stays = {x["id"]: x for x in (await pull(a))["stays"]}
    assert stays[s2]["nights"] == 2
    assert stays[s1]["nights"] == 1 and stays[s1]["deleted_at"] is None


async def _seed_three_stays(a, db_session):  # type: ignore[no-untyped-def]
    """s1 (d1), s2 (d2, d3), s3 (d4) on one trip."""
    place = await _cached(db_session)
    t, s1, s2, s3 = _id(), _id(), _id(), _id()
    d1, d2, d3, d4 = _id(), _id(), _id(), _id()
    r = await push(
        a,
        trip_change(t),
        _stay_change(s1, t, place, nights=1, position=0),
        _stay_change(s2, t, place, nights=2, position=1),
        _stay_change(s3, t, place, nights=1, position=2),
        change("days", d1, {"trip_id": t, "stay_id": s1, "position": 0}),
        change("days", d2, {"trip_id": t, "stay_id": s2, "position": 1}),
        change("days", d3, {"trip_id": t, "stay_id": s2, "position": 2}),
        change("days", d4, {"trip_id": t, "stay_id": s3, "position": 3}),
    )
    assert {x["status"] for x in r.json()["results"]} == {"applied"}, r.text
    return t, (s1, s2, s3), (d1, d2, d3, d4)


async def test_offline_delete_day_that_shrinks_a_stay_replays_without_conflicts(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """writeDeleteDay of d2 (stay s2 keeps one night): the client queues the nights update and the
    day delete plus the position writes of the days after it, in the engine's push order (stay
    updates, day deletes, day positions ascending). The server's own shrink on the day delete
    must agree with the queued nights update."""
    a = await make_actor("a@example.com")
    t, (_s1, s2, _s3), (_d1, d2, d3, d4) = await _seed_three_stays(a, db_session)
    r = await push(
        a,
        change("stays", s2, {"nights": 1}, base=1),
        change("days", d2, base=1, deleted=True),
        change("days", d3, {"position": 1}, base=1),
        change("days", d4, {"position": 2}, base=1),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 4, r.text
    body = await pull(a)
    stays = {x["id"]: x for x in body["stays"]}
    assert (stays[s2]["nights"], stays[s2]["deleted_at"]) == (1, None)
    days = sorted(_live_days(body, t), key=lambda x: x["position"])
    assert [(x["position"], x["stay_id"] == s2) for x in days] == [
        (0, False),
        (1, True),
        (2, False),
    ]


async def test_offline_delete_day_that_empties_a_stay_replays_without_conflicts(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """writeDeleteDay of d1, the only day of s1: the client queues the day delete, the stay delete
    (after the days, see tableRank in sync.ts), the later stays' position writes and the day
    positions. The server already deleted s1 and renumbered the stays on the day delete, so the
    queued stay delete is idempotent and the position writes ask for what the rows already are."""
    a = await make_actor("a@example.com")
    t, (s1, s2, s3), (d1, d2, d3, d4) = await _seed_three_stays(a, db_session)
    r = await push(
        a,
        change("stays", s2, {"position": 0}, base=1),
        change("stays", s3, {"position": 1}, base=1),
        change("days", d1, base=1, deleted=True),
        change("days", d2, {"position": 0}, base=1),
        change("days", d3, {"position": 1}, base=1),
        change("days", d4, {"position": 2}, base=1),
        change("stays", s1, base=1, deleted=True),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 7, r.text
    body = await pull(a)
    stays = {x["id"]: x for x in body["stays"]}
    assert stays[s1]["deleted_at"] is not None
    assert [
        (stays[s]["position"], stays[s]["nights"], stays[s]["deleted_at"]) for s in (s2, s3)
    ] == [
        (0, 2, None),
        (1, 1, None),
    ]
    days = sorted(_live_days(body, t), key=lambda x: x["position"])
    assert [(x["id"], x["position"]) for x in days] == [(d2, 0), (d3, 1), (d4, 2)]


async def test_queued_stay_delete_after_the_servers_own_delete_is_idempotent(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """The day delete already deleted the emptied stay; the client's stay delete, pushed on its
    own afterwards, applies as a no-op."""
    a = await make_actor("a@example.com")
    t, (s1, s2, _s3), (d1, _d2, _d3, _d4) = await _seed_three_stays(a, db_session)
    r = await push(a, change("days", d1, base=1, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
    r = await push(a, change("stays", s1, base=1, deleted=True))
    assert r.json()["results"][0]["status"] == "applied", r.text
    stays = {x["id"]: x for x in (await pull(a))["stays"]}
    assert stays[s1]["deleted_at"] is not None
    assert (stays[s2]["position"], stays[s2]["nights"]) == (0, 2)


async def test_client_stay_delete_batch_detaches_every_day_then_deletes_the_stay(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """writeDeleteStay of a stay with days d1, d2: the client queues stay_id null per day, then the
    stay delete (tableRank puts it after the days). Each detach shrinks the stay on the server and
    the last one deletes it, so the queued stay delete is a no-op."""
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, s, d1, d2 = _id(), _id(), _id(), _id()
    await push(
        a,
        trip_change(t),
        _stay_change(s, t, place),
        change("days", d1, {"trip_id": t, "stay_id": s, "position": 0}),
        change("days", d2, {"trip_id": t, "stay_id": s, "position": 1}),
    )
    r = await push(
        a,
        change("days", d1, {"stay_id": None}, base=1),
        change("days", d2, {"stay_id": None}, base=1),
        change("stays", s, base=1, deleted=True),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 3, r.text
    body = await pull(a)
    assert next(x for x in body["stays"] if x["id"] == s)["deleted_at"] is not None
    days = _live_days(body, t)
    assert len(days) == 2 and {x["stay_id"] for x in days} == {None}


async def test_client_stay_delete_batch_of_the_last_stay_keeps_siblings(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """Deleting the last stay s3 renumbers nobody, so the client batch is only the detach and the
    delete."""
    a = await make_actor("a@example.com")
    t, (s1, s2, s3), (_d1, _d2, _d3, d4) = await _seed_three_stays(a, db_session)
    r = await push(
        a,
        change("days", d4, {"stay_id": None}, base=1),
        change("stays", s3, base=1, deleted=True),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 2, r.text
    body = await pull(a)
    stays = {x["id"]: x for x in body["stays"]}
    assert stays[s3]["deleted_at"] is not None
    assert [
        (stays[s]["position"], stays[s]["nights"], stays[s]["deleted_at"]) for s in (s1, s2)
    ] == [
        (0, 1, None),
        (1, 2, None),
    ]
    assert {x["id"]: x["stay_id"] for x in _live_days(body, t)}[d4] is None


async def test_client_stay_delete_batch_with_renumbering_replays_without_conflicts(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """writeDeleteStay of the middle stay s2 (days d2, d3): numberStays queues s3 position 1, the
    engine pushes it first (stays), then the day detaches, then the stay delete."""
    a = await make_actor("a@example.com")
    t, (s1, s2, s3), (_d1, d2, d3, _d4) = await _seed_three_stays(a, db_session)
    r = await push(
        a,
        change("stays", s3, {"position": 1}, base=1),
        change("days", d2, {"stay_id": None}, base=1),
        change("days", d3, {"stay_id": None}, base=1),
        change("stays", s2, base=1, deleted=True),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 4, r.text
    stays = {x["id"]: x for x in (await pull(a))["stays"]}
    assert stays[s2]["deleted_at"] is not None
    assert (stays[s1]["position"], stays[s3]["position"]) == (0, 1)


async def test_client_stay_delete_batch_also_detaches_a_day_added_on_the_server(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """Another member added day d3 to s while the client was offline. The client detaches only d1
    and d2 (the detaches do not bump the stay's version), so its stay delete with base 1 still
    applies, and the server's own delete detaches d3 as well. Current outcome: no conflict."""
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t, s, d1, d2, d3 = _id(), _id(), _id(), _id(), _id()
    await push(
        a,
        trip_change(t),
        _stay_change(s, t, place, nights=3),
        change("days", d1, {"trip_id": t, "stay_id": s, "position": 0}),
        change("days", d2, {"trip_id": t, "stay_id": s, "position": 1}),
        change("days", d3, {"trip_id": t, "stay_id": s, "position": 2}),
    )
    r = await push(
        a,
        change("days", d1, {"stay_id": None}, base=1),
        change("days", d2, {"stay_id": None}, base=1),
        change("stays", s, base=1, deleted=True),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 3, r.text
    body = await pull(a)
    assert next(x for x in body["stays"] if x["id"] == s)["deleted_at"] is not None
    assert {x["id"]: x["stay_id"] for x in _live_days(body, t)} == {d1: None, d2: None, d3: None}


async def test_client_delete_stay_with_its_days_batch_replays_without_conflicts(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """writeDeleteStay(deleteDays) of the middle stay s2: the later stay's position write, the day
    deletes (each closes up the positions and bumps the later days), the later day's position
    write and the stay delete. The server applies the stay delete first (table order), which
    detaches the days; none of this conflicts with the user's own batch."""
    a = await make_actor("a@example.com")
    t, (s1, s2, s3), (d1, d2, d3, d4) = await _seed_three_stays(a, db_session)
    r = await push(
        a,
        change("stays", s3, {"position": 1}, base=1),
        change("days", d2, base=1, deleted=True),
        change("days", d3, base=1, deleted=True),
        change("days", d4, {"position": 1}, base=1),
        change("stays", s2, base=1, deleted=True),
    )
    assert [x["status"] for x in r.json()["results"]] == ["applied"] * 5, r.text
    body = await pull(a)
    stays = {x["id"]: x for x in body["stays"]}
    assert stays[s2]["deleted_at"] is not None
    assert (stays[s1]["position"], stays[s3]["position"]) == (0, 1)
    days = sorted(_live_days(body, t), key=lambda x: x["position"])
    assert [(x["id"], x["position"]) for x in days] == [(d1, 0), (d4, 1)]
