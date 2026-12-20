"""Wishlist notes pushed over sync are cleaned like the REST API; stored rows stay editable."""

from sqlalchemy import text

from tests.helpers.sync import _id, _two_user_trip, push
from tests.sync.test_sync_wishlist import _cached, item


async def test_sync_push_cleans_the_note(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    wid = _id()
    r = await push(a, item(wid, t, place, note="x\u202ey\u200bz\u200d\nq"))
    res = r.json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["note"] == "xyz\u200d\nq"


async def test_sync_edits_a_row_that_already_holds_invisible_characters(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    wid = _id()
    assert (await push(a, item(wid, t, place, note="plain"))).json()["results"][0][
        "status"
    ] == "applied"
    await db_session.execute(
        text("update wishlist_items set note = :n where id = :i"),
        {"n": "old\u202e\u200b", "i": wid},
    )
    await db_session.commit()
    r = await push(a, item(wid, t, place, base=1, note="old\u202e\u200b", category="view"))
    res = r.json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["category"] == "view"
    r = await push(a, item(wid, t, place, base=res["row"]["version"], note="new\u202e"))
    res = r.json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["note"] == "new"


async def test_sync_push_cleans_the_category(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    r = await push(a, item(_id(), t, place, category="vi\u202eew\u200b"))
    res = r.json()["results"][0]
    assert res["status"] == "applied", res
    assert res["row"]["category"] == "view"


async def _version(actor, wid):  # type: ignore[no-untyped-def]
    from tests.helpers.sync import pull

    rows = (await pull(actor))["wishlist_items"]
    return next(r["version"] for r in rows if r["id"] == wid)


async def test_retried_create_with_dirty_values_is_a_noop(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    wid = _id()
    data = {"note": "x\u202ey", "category": "vi\u200bew"}
    first = (await push(a, item(wid, t, place, **data))).json()["results"][0]
    assert first["status"] == "applied", first
    again = (await push(a, item(wid, t, place, **data))).json()["results"][0]
    assert again["status"] == "applied", again
    assert again["row"]["version"] == first["row"]["version"]
    # a note that cleans to empty is stored as null and the retry is the same row
    wid2 = _id()
    first = (await push(a, item(wid2, t, place, note="\u202e\u200b"))).json()["results"][0]
    assert first["row"]["note"] is None
    again = (await push(a, item(wid2, t, place, note="\u202e\u200b"))).json()["results"][0]
    assert again["status"] == "applied", again
    # a real clash is still a conflict
    clash = (await push(a, item(wid, t, place, note="other"))).json()["results"][0]
    assert clash["status"] == "conflict", clash


async def test_retried_update_with_dirty_values_is_a_noop(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    place = await _cached(db_session)
    wid = _id()
    row = (await push(a, item(wid, t, place, note="start"))).json()["results"][0]["row"]
    upd = {"note": "n\u202eew", "category": "vi\u200bew"}
    first = (await push(a, item(wid, t, place, base=row["version"], **upd))).json()["results"][0]
    assert first["status"] == "applied", first
    assert (first["row"]["note"], first["row"]["category"]) == ("new", "view")
    again = (await push(a, item(wid, t, place, base=row["version"], **upd))).json()["results"][0]
    assert again["status"] == "applied", again
    assert again["row"]["version"] == first["row"]["version"]
    empty = {"note": "\u202e\u200b"}
    cleared = (await push(a, item(wid, t, place, base=first["row"]["version"], **empty))).json()[
        "results"
    ][0]
    assert cleared["row"]["note"] is None
    v = cleared["row"]["version"]
    retry = (await push(a, item(wid, t, place, base=first["row"]["version"], **empty))).json()[
        "results"
    ][0]
    assert retry["status"] == "applied" and retry["row"]["version"] == v, retry
    # a real clash on a stale base is still a conflict
    clash = (await push(a, item(wid, t, place, base=row["version"], note="other"))).json()[
        "results"
    ][0]
    assert clash["status"] == "conflict", clash
