"""Booking place refs: a place must be shared cache (external_ref set) or used by a live stop of
the booking's trip. Private places of other trips and deleted stops do not count."""

from sqlalchemy.ext.asyncio import AsyncSession

from tests.bookings.conftest import Actor, new_booking, new_place, new_shared_place, new_trip
from tests.helpers.bookings import body, bookings_of, confirm_url, make_email


async def stop_at(actor: Actor, trip: str, place: str) -> str:
    day = (await actor.post(f"/api/trips/{trip}/days", {})).json()["id"]
    r = await actor.post(f"/api/trips/{trip}/days/{day}/stops", {"place_id": place})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def test_foreign_private_place_is_422(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    b = await make_actor("b@example.com")
    t_b = await new_trip(b)
    private = await new_place(db_session)  # user-created by someone else, not used by any stop
    r = await b.post(f"/api/trips/{t_b}/bookings", {"type": "train", "start_place_id": private})
    assert r.status_code == 422
    other = await b.post(f"/api/trips/{t_b}/bookings", {"type": "train"})
    assert other.status_code == 201
    r = await b.patch(f"/api/trips/{t_b}/bookings/{other.json()['id']}", {"end_place_id": private})
    assert r.status_code == 422
    assert "place not found" in r.text


async def test_private_place_used_only_in_another_trip_is_422(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t1, t2 = await new_trip(a), await new_trip(a)
    private = await new_place(db_session)
    await stop_at(a, t1, private)
    r = await a.post(f"/api/trips/{t2}/bookings", {"type": "train", "start_place_id": private})
    assert r.status_code == 422


async def test_shared_cache_place_is_allowed(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    b = await make_actor("b@example.com")
    t_b = await new_trip(b)
    shared = await new_shared_place(db_session)
    created = await new_booking(b, t_b, start_place_id=shared)
    assert created["start_place_id"] == shared
    r = await b.patch(f"/api/trips/{t_b}/bookings/{created['id']}", {"end_place_id": shared})
    assert r.status_code == 200 and r.json()["end_place_id"] == shared


async def test_own_private_place_used_in_this_trip_is_allowed(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    private = await new_place(db_session)
    await stop_at(a, t, private)
    b = await new_booking(a, t, start_place_id=private, end_place_id=private)
    assert b["start_place_id"] == private and b["end_place_id"] == private


async def test_private_place_only_in_deleted_stop_is_422(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    private = await new_place(db_session)
    stop = await stop_at(a, t, private)
    assert (await a.delete(f"/api/trips/{t}/stops/{stop}")).status_code == 204
    r = await a.post(f"/api/trips/{t}/bookings", {"type": "train", "start_place_id": private})
    assert r.status_code == 422


async def test_inbox_confirm_rejects_foreign_private_place(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    b = await make_actor("b@example.com")
    t_b = await new_trip(b)
    private = await new_place(db_session)  # another user's private place, unused
    eid = await make_email(db_session, b)
    r = await b.post(confirm_url(eid), body(t_b, start_place_id=private))
    assert r.status_code == 422
    assert await bookings_of(db_session, t_b) == []


async def test_inbox_confirm_accepts_shared_place(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    shared = await new_shared_place(db_session)
    eid = await make_email(db_session, a)
    r = await a.post(confirm_url(eid), body(t, start_place_id=shared))
    assert r.status_code == 201, r.text
    assert r.json()["start_place_id"] == shared


async def test_patch_resending_unchanged_private_place_after_stop_deleted_succeeds(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    private = await new_place(db_session)
    stop = await stop_at(a, t, private)
    created = await new_booking(a, t, start_place_id=private, end_place_id=private)
    assert (await a.delete(f"/api/trips/{t}/stops/{stop}")).status_code == 204
    r = await a.patch(
        f"/api/trips/{t}/bookings/{created['id']}",
        {"start_place_id": private, "end_place_id": private, "provider": "Renfe"},
    )
    assert r.status_code == 200, r.text
    assert r.json()["provider"] == "Renfe" and r.json()["start_place_id"] == private


async def test_patch_changing_to_unusable_private_place_is_still_checked(
    make_actor, db_session: AsyncSession
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    used = await new_place(db_session)
    stop = await stop_at(a, t, used)
    created = await new_booking(a, t, start_place_id=used)
    assert (await a.delete(f"/api/trips/{t}/stops/{stop}")).status_code == 204
    other = await new_place(db_session)  # never used by a stop of this trip
    r = await a.patch(f"/api/trips/{t}/bookings/{created['id']}", {"start_place_id": other})
    assert r.status_code == 422 and "place not found" in r.text
    # Unchanged start place is skipped, but a changed end place in the same patch is checked.
    r = await a.patch(
        f"/api/trips/{t}/bookings/{created['id']}", {"start_place_id": used, "end_place_id": other}
    )
    assert r.status_code == 422
