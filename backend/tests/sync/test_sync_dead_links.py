"""A push whose optional link points at a since-deleted row of the same trip stores the row
without the link; any other bad link is still refused."""

from rumbo.budget.fx import get_rate_source
from tests.helpers.budget import OfflineSource
from tests.helpers.sync import _id, _two_user_trip, change, pull, push, trip_change
from tests.sync.test_sync_expenses import expense_change
from tests.sync.test_sync_lodgings import _cached


def _results(response):  # type: ignore[no-untyped-def]
    assert response.status_code in (200, 409), response.text
    return response.json()["results"]


def booking_change(id: str, trip: str, base: int | None = None, **data):  # type: ignore[no-untyped-def,type-arg]
    body = {"trip_id": trip, "type": "activity", "provider": "Tours", **data}
    return change("bookings", id, body, base)


async def _setup(make_actor, db_session):  # type: ignore[no-untyped-def]
    """A trip of two members with a day, a stop on it and a booking."""
    a, b, t, uid = await _two_user_trip(make_actor, db_session)
    for actor in (a, b):
        actor.app.dependency_overrides[get_rate_source] = OfflineSource
    place = await _cached(db_session)
    day, stop, booking = _id(), _id(), _id()
    out = _results(
        await push(
            a,
            change("days", day, {"trip_id": t}),
            change("stops", stop, {"day_id": day, "place_id": place}),
            booking_change(booking, t),
        )
    )
    assert [r["status"] for r in out] == ["applied"] * 3, out
    return a, b, t, uid, place, day, stop, booking


async def _delete(actor, table: str, id: str) -> None:  # type: ignore[no-untyped-def]
    row = next(r for r in (await pull(actor))[table] if r["id"] == id)
    out = _results(await push(actor, change(table, id, {}, row["version"], deleted=True)))
    assert out[0]["status"] == "applied", out


async def test_expense_with_deleted_day_is_stored_without_it(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid, _, day, _, _ = await _setup(make_actor, db_session)
    await _delete(b, "days", day)
    e = _id()
    create = expense_change(e, t, uid, day_id=day, note="Dinner")
    out = _results(await push(a, create))
    assert out[0]["status"] == "applied", out
    row = out[0]["row"]
    assert (row["day_id"], row["note"]) == (None, "Dinner")
    assert sorted(s["share_minor"] for s in row["shares"]) == [500, 500]
    # a retry whose first answer was lost is a no-op, not a conflict
    again = _results(await push(a, create))[0]
    assert (again["status"], again["row"]["version"]) == ("applied", row["version"])


async def test_expense_with_deleted_booking_is_stored_without_it(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid, _, _, _, booking = await _setup(make_actor, db_session)
    await _delete(b, "bookings", booking)
    create = expense_change(_id(), t, uid, booking_id=booking)
    out = _results(await push(a, create))
    assert out[0]["status"] == "applied", out
    assert out[0]["row"]["booking_id"] is None
    assert _results(await push(a, create))[0]["status"] == "applied"


async def test_booking_with_deleted_stop_is_stored_without_it(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _, _, _, stop, _ = await _setup(make_actor, db_session)
    await _delete(b, "stops", stop)
    create = booking_change(_id(), t, stop_id=stop)
    out = _results(await push(a, create))
    assert out[0]["status"] == "applied", out
    assert (out[0]["row"]["stop_id"], out[0]["row"]["provider"]) == (None, "Tours")
    assert _results(await push(a, create))[0]["status"] == "applied"


async def test_booking_with_stop_of_a_deleted_day_is_stored_without_it(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _, _, day, stop, _ = await _setup(make_actor, db_session)
    await _delete(b, "days", day)
    out = _results(await push(a, booking_change(_id(), t, stop_id=stop)))
    assert (out[0]["status"], out[0]["row"]["stop_id"]) == ("applied", None)


async def test_lodging_with_deleted_booking_is_stored_without_it(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, _, place, _, _, _ = await _setup(make_actor, db_session)
    booking = _id()
    await push(a, booking_change(booking, t, type="accommodation"))
    await _delete(b, "bookings", booking)
    create = change("lodgings", _id(), {"trip_id": t, "place_id": place, "booking_id": booking})
    out = _results(await push(a, create))
    assert (out[0]["status"], out[0]["row"]["booking_id"]) == ("applied", None)
    assert _results(await push(a, create))[0]["status"] == "applied"


async def test_updates_drop_a_deleted_link_and_keep_the_other_edits(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid, _, day, stop, booking = await _setup(make_actor, db_session)
    e, other = _id(), _id()
    await push(a, expense_change(e, t, uid), booking_change(other, t))
    await _delete(b, "days", day)
    await _delete(b, "bookings", booking)
    out = _results(
        await push(
            a,
            change("expenses", e, {"day_id": day, "booking_id": booking, "note": "Late"}, 1),
            change("bookings", other, {"stop_id": stop, "provider": "Boats"}, 1),
        )
    )
    assert [r["status"] for r in out] == ["applied", "applied"], out
    by_table = {r["table"]: r["row"] for r in out}
    assert (by_table["expenses"]["day_id"], by_table["expenses"]["booking_id"]) == (None, None)
    assert by_table["expenses"]["note"] == "Late"
    assert (by_table["bookings"]["stop_id"], by_table["bookings"]["provider"]) == (None, "Boats")


async def test_links_to_rows_of_another_trip_are_still_refused(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, t, uid, place, day, stop, booking = await _setup(make_actor, db_session)
    mine = _id()
    await push(a, trip_change(mine))
    # deleted and live rows of trip `t`, and an id nobody has: from `mine`, all the same answer
    await _delete(a, "stops", stop)
    await _delete(a, "bookings", booking)
    await _delete(a, "days", day)
    for dead, unknown in ((day, _id()), (booking, _id()), (stop, _id())):
        key = {day: "day_id", booking: "booking_id", stop: "stop_id"}[dead]
        answers = []
        for link in (dead, unknown):
            create = (
                booking_change(_id(), mine, stop_id=link)
                if key == "stop_id"
                else expense_change(
                    _id(),
                    mine,
                    uid,
                    shares=[{"user_id": uid["a"]}],
                    **{key: link},
                )
            )
            out = _results(await push(a, create))[0]
            answers.append((out["status"], out["code"], out["message"]))
        assert answers[0] == answers[1] and answers[0][0] == "rejected", answers


async def test_rest_still_refuses_a_deleted_day(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, t, uid, _, day, _, _ = await _setup(make_actor, db_session)
    await _delete(b, "days", day)
    body = {
        "day_id": day,
        "category": "food",
        "amount_minor": 100,
        "currency": "EUR",
        "spent_on": "2027-05-01",
    }
    r = await a.post(f"/api/trips/{t}/expenses", body)
    assert r.status_code == 422, r.text


async def test_retried_create_edited_to_add_a_live_or_unknown_link_is_not_dropped(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    """The first answer was lost and the user then linked the row: "applied" would lose the link."""
    a, _, t, uid, place, day, stop, booking = await _setup(make_actor, db_session)
    accommodation = _id()
    await push(a, booking_change(accommodation, t, type="accommodation"))
    creates = {
        "day_id": (expense_change(_id(), t, uid), day),
        "booking_id": (expense_change(_id(), t, uid), booking),
        "stop_id": (booking_change(_id(), t), stop),
    }
    lodging = change("lodgings", _id(), {"trip_id": t, "place_id": place})
    for create, live in [*creates.values(), (lodging, accommodation)]:
        key = next((k for k, v in creates.items() if v[0] is create), "booking_id")
        assert _results(await push(a, create))[0]["status"] == "applied"
        for link in (live, _id()):
            retry = {**create, "data": {**create["data"], key: link}}
            out = _results(await push(a, retry))[0]
            assert (out["status"], out["row"][key]) == ("conflict", None), (key, out)


async def test_retried_create_stays_applied_when_its_link_is_deleted_afterwards(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, b, t, uid, _, day, _, _ = await _setup(make_actor, db_session)
    create = expense_change(_id(), t, uid, day_id=day)
    assert _results(await push(a, create))[0]["row"]["day_id"] == day
    await _delete(b, "days", day)
    assert _results(await push(a, create))[0]["status"] == "applied"
