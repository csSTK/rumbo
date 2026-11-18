"""Booking travellers over sync: traveller_ids on the row, member validation, removal cleanup."""

from sqlalchemy import text

from tests.helpers.sync import _id, _two_user_trip, change, pull, push


def bc(id: str, trip: str, base: int | None = None, **data):  # type: ignore[no-untyped-def]
    body = {"trip_id": trip, "type": "train", **data}
    if base is not None:
        body.pop("trip_id")
    return change("bookings", id, body, base)


async def test_set_and_clear_travellers_via_sync(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    bid = _id()
    res = (await push(a, bc(bid, t))).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["traveller_ids"] == []
    res = (await push(a, bc(bid, t, 1, traveller_ids=[uid["b"]]))).json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["traveller_ids"] == [uid["b"]] and res["row"]["version"] == 2
    for actor in (a, b):
        row = next(r for r in (await pull(actor))["bookings"] if r["id"] == bid)
        assert row["traveller_ids"] == [uid["b"]]
    res = (await push(a, bc(bid, t, 2, traveller_ids=[]))).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["traveller_ids"] == []


async def test_create_with_travellers_via_sync(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    res = (await push(a, bc(_id(), t, traveller_ids=[uid["a"], uid["b"]]))).json()["results"][0]
    assert res["status"] == "applied", res
    assert sorted(res["row"]["traveller_ids"]) == sorted([uid["a"], uid["b"]])


async def test_non_member_traveller_is_invalid(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    res = (await push(a, bc(_id(), t, traveller_ids=[str(_id())]))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res
    bid = _id()
    await push(a, bc(bid, t, traveller_ids=[uid["a"]]))
    res = (await push(a, bc(bid, t, 1, traveller_ids=[_id()]))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res


async def test_resent_travellers_in_other_order_is_not_a_conflict(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    bid = _id()
    ids_ = [uid["a"], uid["b"]]
    await push(a, bc(bid, t, traveller_ids=ids_))
    res = (await push(a, bc(bid, t, traveller_ids=list(reversed(ids_))))).json()["results"][0]
    assert res["status"] == "applied", res


async def test_member_removal_pulls_cleaned_booking(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    bid = _id()
    await push(a, bc(bid, t, traveller_ids=[uid["a"], uid["b"]]))
    since = (await pull(a))["cursor"]
    assert (await a.delete(f"/api/trips/{t}/members/{uid['b']}")).status_code == 204
    # Production removes the member in its own later transaction; the shared test transaction
    # would otherwise leave updated_at at its frozen now(), older than the pull cursor.
    await db_session.execute(
        text("UPDATE bookings SET updated_at = clock_timestamp() WHERE trip_id = :t"), {"t": t}
    )
    await db_session.commit()
    row = next(r for r in (await pull(a, since))["bookings"] if r["id"] == bid)
    assert row["traveller_ids"] == [uid["a"]] and row["version"] == 2
