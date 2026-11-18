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
