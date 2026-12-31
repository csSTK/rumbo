import uuid
from datetime import UTC, datetime

from sqlalchemy import select

from rumbo.trips.models import Stay, Stop
from tests.helpers.trips import _day, _days, _place, _stop, _trip
from tests.trips.stay_helpers import _cached, _layout, _stay, _stays, _trip_row


async def test_create_stay_creates_its_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-01")
    place = await _cached(db_session)
    s = await _stay(a, t, place, 3)
    assert s["nights"] == 3 and s["position"] == 0 and s["place_id"] == place
    days = await _days(a, t)
    assert _layout(days) == [s["id"]] * 3
    assert [d["position"] for d in days] == [0, 1, 2]
    assert (await _trip_row(a, t))["end_date"] == "2027-05-03"
    assert [x["id"] for x in await _stays(a, t)] == [s["id"]]


async def test_stays_are_inserted_at_their_position_with_days_in_block(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _cached(db_session)
    s1 = await _stay(a, t, place, 2)
    s2 = await _stay(a, t, place, 1)
    s0 = await _stay(a, t, place, 2, position=0)
    assert [x["id"] for x in await _stays(a, t)] == [s0["id"], s1["id"], s2["id"]]
    assert [x["position"] for x in await _stays(a, t)] == [0, 1, 2]
    days = await _days(a, t)
    assert _layout(days) == [s0["id"]] * 2 + [s1["id"]] * 2 + [s2["id"]]
    assert [d["position"] for d in days] == list(range(5))


async def test_nights_up_and_down_shift_later_days_and_end_date(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-03")
    place = await _cached(db_session)
    s1 = await _stay(a, t, place, 2)
    s2 = await _stay(a, t, place, 1)
    r = await a.patch(f"/api/trips/{t}/stays/{s1['id']}", {"nights": 4})
    assert r.status_code == 200 and r.json()["nights"] == 4, r.text
    days = await _days(a, t)
    assert _layout(days) == [s1["id"]] * 4 + [s2["id"]]
    assert [d["position"] for d in days] == list(range(5))
    assert (await _trip_row(a, t))["end_date"] == "2027-05-05"
    r = await a.patch(f"/api/trips/{t}/stays/{s1['id']}", {"nights": 3})
    assert r.status_code == 200
    days = await _days(a, t)
    assert _layout(days) == [s1["id"]] * 3 + [s2["id"]]
    assert [d["position"] for d in days] == list(range(4))
    assert (await _trip_row(a, t))["end_date"] == "2027-05-04"


async def test_nights_down_deletes_last_days_with_their_stops(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _cached(db_session)
    s = await _stay(a, t, place, 2)
    days = await _days(a, t)
    stop = await _stop(a, t, days[1]["id"], place)
    r = await a.patch(f"/api/trips/{t}/stays/{s['id']}", {"nights": 1})
    assert r.status_code == 200, r.text
    assert [d["id"] for d in await _days(a, t)] == [days[0]["id"]]
    row = await db_session.scalar(select(Stop).where(Stop.id == uuid.UUID(stop["id"])))
    await db_session.refresh(row)
    assert row.deleted_at is not None


async def test_end_date_untouched_without_start_date(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    await _stay(a, t, await _cached(db_session), 2)
    row = await _trip_row(a, t)
    assert row["start_date"] is None and row["end_date"] is None


async def test_move_keeps_the_block_contiguous(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _cached(db_session)
    s1 = await _stay(a, t, place, 2)
    s2 = await _stay(a, t, place, 1)
    s3 = await _stay(a, t, place, 3)
    r = await a.patch(f"/api/trips/{t}/stays/{s1['id']}", {"position": 2})
    assert r.status_code == 200, r.text
    assert [x["id"] for x in await _stays(a, t)] == [s2["id"], s3["id"], s1["id"]]
    days = await _days(a, t)
    assert _layout(days) == [s2["id"]] + [s3["id"]] * 3 + [s1["id"]] * 2
    assert [d["position"] for d in days] == list(range(6))
    r = await a.patch(f"/api/trips/{t}/stays/{s1['id']}", {"position": 0})
    assert _layout(await _days(a, t)) == [s1["id"]] * 2 + [s2["id"]] + [s3["id"]] * 3
    assert [x["position"] for x in await _stays(a, t)] == [0, 1, 2]


async def test_delete_stay_with_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-03")
    place = await _cached(db_session)
    s1 = await _stay(a, t, place, 2)
    s2 = await _stay(a, t, place, 1)
    r = await a.delete(f"/api/trips/{t}/stays/{s1['id']}?delete_days=true")
    assert r.status_code == 204, r.text
    assert [x["id"] for x in await _stays(a, t)] == [s2["id"]]
    assert [x["position"] for x in await _stays(a, t)] == [0]
    days = await _days(a, t)
    assert _layout(days) == [s2["id"]] and days[0]["position"] == 0
    assert (await _trip_row(a, t))["end_date"] == "2027-05-01"


async def test_delete_stay_keeping_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _cached(db_session)
    s = await _stay(a, t, place, 2)
    r = await a.delete(f"/api/trips/{t}/stays/{s['id']}")
    assert r.status_code == 204, r.text
    assert await _stays(a, t) == []
    days = await _days(a, t)
    assert _layout(days) == [None, None] and len(days) == 2
    r = await a.delete(f"/api/trips/{t}/stays/{s['id']}")
    assert r.status_code == 404


async def test_stay_validation_and_access(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    v = await make_actor("v@example.com")
    t = await _trip(a)
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    place = await _cached(db_session)
    # Unknown, and another trip's private place -> 422.
    for bad in (str(uuid.uuid4()), await _place(db_session, "Private")):
        r = await a.post(f"/api/trips/{t}/stays", {"place_id": bad, "nights": 1})
        assert r.status_code == 422, r.text
    r = await a.post(f"/api/trips/{t}/stays", {"place_id": place, "nights": 0})
    assert r.status_code == 422
    s = await _stay(a, t, place, 1)
    # Viewer reads, cannot write; outsider gets 404.
    assert len(await _stays(v, t)) == 1
    r = await v.post(f"/api/trips/{t}/stays", {"place_id": place, "nights": 1})
    assert r.status_code == 403
    assert (await v.patch(f"/api/trips/{t}/stays/{s['id']}", {"nights": 2})).status_code == 403
    assert (await v.delete(f"/api/trips/{t}/stays/{s['id']}")).status_code == 403
    assert (await b.get(f"/api/trips/{t}/stays")).status_code == 404
    # Another trip's stay id.
    t2 = await _trip(a)
    assert (await a.patch(f"/api/trips/{t2}/stays/{s['id']}", {"nights": 2})).status_code == 404
    # Duplicate client id.
    r = await a.post(f"/api/trips/{t}/stays", {"id": s["id"], "place_id": place, "nights": 1})
    assert r.status_code == 409


async def test_day_stay_id_must_belong_to_the_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    t2 = await _trip(a)
    place = await _cached(db_session)
    s = await _stay(a, t, place, 1)
    foreign = await _stay(a, t2, place, 1)
    d = await _day(a, t, stay_id=s["id"])
    assert d["stay_id"] == s["id"]
    r = await a.post(f"/api/trips/{t}/days", {"stay_id": foreign["id"]})
    assert r.status_code == 422, r.text
    r = await a.post(f"/api/trips/{t}/days", {"stay_id": str(uuid.uuid4())})
    assert r.status_code == 422
    r = await a.patch(f"/api/trips/{t}/days/{d['id']}", {"stay_id": foreign["id"]})
    assert r.status_code == 422
    r = await a.patch(f"/api/trips/{t}/days/{d['id']}", {"stay_id": None})
    assert r.status_code == 200 and r.json()["stay_id"] is None


async def test_deleted_stay_is_not_a_valid_day_stay_id(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    s = await _stay(a, t, await _cached(db_session), 1)
    await a.delete(f"/api/trips/{t}/stays/{s['id']}")
    r = await a.post(f"/api/trips/{t}/days", {"stay_id": s["id"]})
    assert r.status_code == 422


async def test_delete_day_lowers_its_stays_nights(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _cached(db_session)
    s = await _stay(a, t, place, 3)
    assert s["nights"] == 3
    days = await _days(a, t)
    r = await a.delete(f"/api/trips/{t}/days/{days[1]['id']}")
    assert r.status_code == 204, r.text
    assert [x["nights"] for x in await _stays(a, t)] == [2]
    assert [d["id"] for d in await _days(a, t)] == [days[0]["id"], days[2]["id"]]


async def test_delete_days_only_day_deletes_the_stay(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _cached(db_session)
    s1 = await _stay(a, t, place, 1)
    s2 = await _stay(a, t, place, 2)
    days = await _days(a, t)
    r = await a.delete(f"/api/trips/{t}/days/{days[0]['id']}")
    assert r.status_code == 204, r.text
    stays = await _stays(a, t)
    assert [(x["id"], x["position"]) for x in stays] == [(s2["id"], 0)]
    assert s1["id"] not in [x["id"] for x in stays]


async def _soft_delete_stay(db_session, stay_id: str) -> None:  # type: ignore[no-untyped-def]
    stay = await db_session.get(Stay, uuid.UUID(stay_id))
    assert stay is not None
    stay.deleted_at = datetime.now(UTC)
    await db_session.commit()


async def test_day_update_accepts_unchanged_stay_id_of_a_deleted_stay(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a)
    s = await _stay(a, t, await _cached(db_session), 1)
    d = await _day(a, t, stay_id=s["id"])
    await _soft_delete_stay(db_session, s["id"])
    r = await a.patch(f"/api/trips/{t}/days/{d['id']}", {"title": "Renamed", "stay_id": s["id"]})
    assert r.status_code == 200, r.text
    assert r.json()["title"] == "Renamed"
    assert r.json()["stay_id"] == s["id"]


async def test_day_update_rejects_changing_to_a_deleted_stay(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _cached(db_session)
    live = await _stay(a, t, place, 1)
    gone = await _stay(a, t, place, 1)
    d = await _day(a, t, stay_id=live["id"])
    await _soft_delete_stay(db_session, gone["id"])
    r = await a.patch(f"/api/trips/{t}/days/{d['id']}", {"stay_id": gone["id"]})
    assert r.status_code == 422, r.text
    assert (await _days(a, t))[0]["stay_id"] == live["id"]


async def test_moving_a_day_to_another_stay_adjusts_both_nights(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _cached(db_session)
    s1 = await _stay(a, t, place, 3)
    s2 = await _stay(a, t, place, 2)
    days = await _days(a, t)
    r = await a.patch(f"/api/trips/{t}/days/{days[2]['id']}", {"stay_id": s2["id"]})
    assert r.status_code == 200, r.text
    nights = {x["id"]: x["nights"] for x in await _stays(a, t)}
    assert nights == {s1["id"]: 2, s2["id"]: 3}


async def test_moving_a_stays_only_day_deletes_that_stay(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    place = await _cached(db_session)
    s1 = await _stay(a, t, place, 1)
    s2 = await _stay(a, t, place, 2)
    days = await _days(a, t)
    r = await a.patch(f"/api/trips/{t}/days/{days[0]['id']}", {"stay_id": s2["id"]})
    assert r.status_code == 200, r.text
    stays = await _stays(a, t)
    assert [(x["id"], x["position"], x["nights"]) for x in stays] == [(s2["id"], 0, 3)]
    assert s1["id"] not in [x["id"] for x in stays]


async def test_detaching_a_day_from_its_stay_lowers_its_nights(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    s = await _stay(a, t, await _cached(db_session), 3)
    days = await _days(a, t)
    r = await a.patch(f"/api/trips/{t}/days/{days[2]['id']}", {"stay_id": None})
    assert r.status_code == 200, r.text
    assert [x["nights"] for x in await _stays(a, t)] == [2]
    assert s["nights"] == 3


async def _delete_day_end_date(a, t: str, index: int) -> str | None:  # type: ignore[no-untyped-def]
    days = await _days(a, t)
    r = await a.delete(f"/api/trips/{t}/days/{days[index]['id']}")
    assert r.status_code == 204, r.text
    return (await _trip_row(a, t))["end_date"]


async def test_deleting_the_last_day_moves_the_end_date_back(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-03")
    for _ in range(3):
        await _day(a, t)
    assert await _delete_day_end_date(a, t, 2) == "2027-05-02"


async def test_deleting_a_middle_day_keeps_the_end_date(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-03")
    for _ in range(3):
        await _day(a, t)
    assert await _delete_day_end_date(a, t, 1) == "2027-05-03"


async def test_deleting_a_day_of_an_undated_trip_leaves_dates_null(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    for _ in range(2):
        await _day(a, t)
    assert await _delete_day_end_date(a, t, 1) is None


async def test_nights_up_takes_the_kept_day_before_adding_a_new_one(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _trip(a, start_date="2027-05-01", end_date="2027-05-03")
    place = await _cached(db_session)
    s1 = await _stay(a, t, place, 2)
    s2 = await _stay(a, t, place, 1)
    before = [d["id"] for d in await _days(a, t)]
    r = await a.patch(f"/api/trips/{t}/days/{before[1]}", {"stay_id": None})
    assert r.status_code == 200, r.text
    assert _layout(await _days(a, t)) == [s1["id"], None, s2["id"]]
    r = await a.patch(f"/api/trips/{t}/stays/{s1['id']}", {"nights": 2})
    assert r.status_code == 200, r.text
    days = await _days(a, t)
    assert [d["id"] for d in days] == before
    assert _layout(days) == [s1["id"], s1["id"], s2["id"]]
    assert (await _trip_row(a, t))["end_date"] == "2027-05-03"
    r = await a.patch(f"/api/trips/{t}/stays/{s1['id']}", {"nights": 3})
    assert r.status_code == 200, r.text
    days = await _days(a, t)
    assert _layout(days) == [s1["id"]] * 3 + [s2["id"]]
    assert (await _trip_row(a, t))["end_date"] == "2027-05-04"
