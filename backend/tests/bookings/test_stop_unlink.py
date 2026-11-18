"""Soft-deleting a stop (directly or through its day) clears the stop link of bookings that point
at it, with a version bump so the change syncs. Links to other stops stay."""

from sqlalchemy.ext.asyncio import AsyncSession

from tests.bookings.conftest import Actor, new_booking, new_shared_place, new_stop, new_trip


async def _booking(actor: Actor, trip: str, booking_id: str) -> dict:  # type: ignore[type-arg]
    r = await actor.get(f"/api/trips/{trip}/bookings/{booking_id}")
    assert r.status_code == 200, r.text
    return r.json()


async def test_deleting_stop_clears_booking_stop_link_and_bumps_version(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    stop = await new_stop(a, db_session, t)
    booking = await new_booking(a, t, stop_id=stop)
    before = await _booking(a, t, booking["id"])
    assert before["stop_id"] == stop

    assert (await a.delete(f"/api/trips/{t}/stops/{stop}")).status_code == 204

    after = await _booking(a, t, booking["id"])
    assert after["stop_id"] is None
    assert after["version"] == before["version"] + 1


async def test_deleting_day_clears_stop_links_of_its_stops(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    stop = await new_stop(a, db_session, t)
    booking = await new_booking(a, t, stop_id=stop)
    day = (await a.get(f"/api/trips/{t}/days")).json()[0]["id"]

    assert (await a.delete(f"/api/trips/{t}/days/{day}")).status_code == 204

    assert (await _booking(a, t, booking["id"]))["stop_id"] is None


async def test_deleting_one_stop_keeps_links_to_other_stops(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    gone = await new_stop(a, db_session, t)
    kept = await new_stop(a, db_session, t)
    linked_gone = await new_booking(a, t, stop_id=gone)
    linked_kept = await new_booking(a, t, stop_id=kept)

    assert (await a.delete(f"/api/trips/{t}/stops/{gone}")).status_code == 204

    assert (await _booking(a, t, linked_gone["id"]))["stop_id"] is None
    assert (await _booking(a, t, linked_kept["id"]))["stop_id"] == kept


async def _stay_with_linked_stop(  # type: ignore[no-untyped-def]
    actor: Actor, db_session: AsyncSession
):
    """A trip with a 2-night stay (cached place), a stop on its second day and a booking on it."""
    t = await new_trip(actor)
    place = await new_shared_place(db_session)
    r = await actor.post(f"/api/trips/{t}/stays", {"place_id": place, "nights": 2})
    assert r.status_code == 201, r.text
    stay = r.json()["id"]
    days = (await actor.get(f"/api/trips/{t}/days")).json()
    r = await actor.post(f"/api/trips/{t}/days/{days[1]['id']}/stops", {"place_id": place})
    assert r.status_code == 201, r.text
    stop = r.json()["id"]
    booking = await new_booking(actor, t, stop_id=stop)
    return t, stay, stop, booking


async def test_nights_decrease_dropping_a_linked_stop_clears_booking_link(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, stay, _stop, booking = await _stay_with_linked_stop(a, db_session)
    before = await _booking(a, t, booking["id"])

    r = await a.patch(f"/api/trips/{t}/stays/{stay}", {"nights": 1})
    assert r.status_code == 200, r.text

    after = await _booking(a, t, booking["id"])
    assert after["stop_id"] is None
    assert after["version"] == before["version"] + 1


async def test_delete_stay_with_days_clears_linked_stop_booking_link(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t, stay, _stop, booking = await _stay_with_linked_stop(a, db_session)
    before = await _booking(a, t, booking["id"])

    r = await a.delete(f"/api/trips/{t}/stays/{stay}?delete_days=true")
    assert r.status_code == 204, r.text

    after = await _booking(a, t, booking["id"])
    assert after["stop_id"] is None
    assert after["version"] == before["version"] + 1
