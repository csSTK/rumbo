"""Day absences over sync: roles, member and day validation, uniqueness, scoping, tombstones."""

from sqlalchemy import select

from rumbo.auth.models import User
from tests.helpers.sync import _id, _two_user_trip, change, pull, push, trip_change, txn_since
from tests.helpers.sync import ids as row_ids


def absence(id, day, trip, user, base=None, **data):  # type: ignore[no-untyped-def]
    return change(
        "day_absences", id, {"trip_id": trip, "day_id": day, "user_id": user, **data}, base
    )


async def _day(actor, trip):  # type: ignore[no-untyped-def]
    d = _id()
    res = (await push(actor, change("days", d, {"trip_id": trip, "title": "D1"}))).json()
    assert res["results"][0]["status"] == "applied", res
    return d


async def _create(actor, day, trip, user):  # type: ignore[no-untyped-def]
    res = (await push(actor, absence(_id(), day, trip, user))).json()["results"][0]
    assert res["status"] == "applied", res
    return res["row"]


async def test_member_pushes_own_absence_and_all_members_pull(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    viewer = await make_actor("c@example.com")
    d = await _day(a, t)
    row = await _create(b, d, t, uid["b"])
    assert row["user_id"] == uid["b"] and row["day_id"] == d and row["trip_id"] == t
    assert row["version"] == 1 and row["deleted_at"] is None
    for actor in (a, b, viewer):
        assert row_ids((await pull(actor))["day_absences"]) == {row["id"]}


async def test_owner_and_editor_can_set_absence_for_other_member(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    await _create(a, d, t, uid["b"])
    d2 = await _day(a, t)
    await _create(b, d2, t, uid["a"])


async def test_viewer_cannot_write(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    viewer = await make_actor("c@example.com")
    d = await _day(a, t)
    res = (await push(viewer, absence(_id(), d, t, uid["c"]))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "forbidden", res
    row = await _create(a, d, t, uid["a"])
    res = (
        await push(viewer, change("day_absences", row["id"], {}, row["version"], deleted=True))
    ).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "forbidden", res
    assert row_ids((await pull(a))["day_absences"]) == {row["id"]}


async def test_user_must_be_trip_member(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    await make_actor("d@example.com")
    stranger = str(await db_session.scalar(select(User.id).where(User.email == "d@example.com")))
    d = await _day(a, t)
    for user in (_id(), stranger):
        res = (await push(a, absence(_id(), d, t, user))).json()["results"][0]
        assert res["status"] == "rejected" and res["code"] == "invalid", res
    assert (await pull(a))["day_absences"] == []


async def test_day_of_another_trip_is_rejected(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    other = await make_actor("d@example.com")
    t2 = _id()
    await push(other, trip_change(t2))
    foreign = await _day(other, t2)
    # The day exists, but not in the named trip.
    res = (await push(a, absence(_id(), foreign, t, uid["a"]))).json()["results"][0]
    assert res["status"] == "rejected", res
    # Naming the foreign trip: caller is no member there.
    res = (await push(a, absence(_id(), foreign, t2, uid["a"]))).json()["results"][0]
    assert res["status"] == "rejected", res
    assert (await pull(a))["day_absences"] == []
    assert (await pull(other))["day_absences"] == []
    # Unknown day.
    res = (await push(a, absence(_id(), _id(), t, uid["a"]))).json()["results"][0]
    assert res["status"] == "rejected", res


async def test_stranger_cannot_read_or_write(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    row = await _create(a, d, t, uid["a"])
    s = await make_actor("d@example.com")
    assert (await pull(s))["day_absences"] == []
    res = (
        await push(s, change("day_absences", row["id"], {}, row["version"], deleted=True))
    ).json()["results"][0]
    assert res["status"] == "rejected", res
    res = (await push(s, absence(row["id"], d, t, uid["a"]))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res


async def test_second_live_absence_for_same_day_and_member_is_rejected(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    await _create(a, d, t, uid["a"])
    res = (await push(a, absence(_id(), d, t, uid["a"]))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "already_absent", res
    assert len((await pull(a))["day_absences"]) == 1


async def test_retried_create_is_idempotent(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    i = _id()
    first = (await push(a, absence(i, d, t, uid["a"]))).json()["results"][0]
    again = (await push(a, absence(i, d, t, uid["a"]))).json()["results"][0]
    assert first["status"] == again["status"] == "applied"
    assert len((await pull(a))["day_absences"]) == 1


async def test_rows_cannot_be_edited(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    d, d2 = await _day(a, t), await _day(a, t)
    row = await _create(a, d, t, uid["a"])
    res = (await push(a, absence(row["id"], d2, t, uid["a"], row["version"]))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res
    res = (await push(a, absence(row["id"], d, t, uid["b"], row["version"]))).json()["results"][0]
    assert res["status"] == "rejected" and res["code"] == "invalid", res


async def test_delete_is_a_tombstone_and_allows_recreate(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    row = await _create(b, d, t, uid["b"])
    since = await txn_since(db_session)
    res = (
        await push(b, change("day_absences", row["id"], {}, row["version"], deleted=True))
    ).json()["results"][0]
    assert res["status"] == "applied" and res["row"]["deleted_at"] is not None, res
    gone = (await pull(a, since))["day_absences"]
    assert [r["id"] for r in gone] == [row["id"]] and gone[0]["deleted_at"] is not None
    # Deleting twice is a no-op; the pair can be absent again with a new id.
    again = (
        await push(b, change("day_absences", row["id"], {}, res["row"]["version"], deleted=True))
    ).json()["results"][0]
    assert again["status"] == "applied", again
    await _create(b, d, t, uid["b"])


async def test_stale_delete_conflicts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid = await _two_user_trip(make_actor, db_session)
    d = await _day(a, t)
    row = await _create(a, d, t, uid["a"])
    res = (await push(a, change("day_absences", row["id"], {}, 99, deleted=True))).json()
    assert res["results"][0]["status"] == "conflict", res
