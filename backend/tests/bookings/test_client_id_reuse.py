"""A client-supplied booking id that exists in a trip the caller cannot see must not reveal that
it exists: the response is the same invalid-id 422 as any other invalid id. A duplicate inside
the caller's own trip keeps 409, so idempotent retries still work."""

from tests.bookings.conftest import new_booking, new_id, new_trip
from tests.sync.test_sync_api import change, push

INVALID_ID = {"code": "validation_error", "message": "Invalid booking id"}


async def test_foreign_trip_id_is_the_invalid_id_response(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    other = await make_actor("other@example.com")
    foreign_trip = await new_trip(owner)
    foreign_booking = await new_booking(owner, foreign_trip)
    mine = await new_trip(other)

    r = await other.post(
        f"/api/trips/{mine}/bookings", {"id": foreign_booking["id"], "type": "train"}
    )
    assert r.status_code == 422, r.text
    assert r.json() == INVALID_ID

    # The owner's booking is untouched and still only visible to the owner.
    assert (await owner.get(f"/api/trips/{foreign_trip}/bookings/{foreign_booking['id']}")).json()[
        "id"
    ] == foreign_booking["id"]
    assert (await other.get(f"/api/trips/{mine}/bookings")).json() == []


async def test_same_trip_duplicate_id_is_still_409(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    bid = new_id()
    await new_booking(a, t, id=bid)
    r = await a.post(f"/api/trips/{t}/bookings", {"id": bid, "type": "train"})
    assert r.status_code == 409, r.text
    assert r.json() == {"code": "conflict", "message": "A booking with this id already exists"}


async def test_same_trip_duplicate_of_deleted_booking_is_still_409(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    bid = new_id()
    await new_booking(a, t, id=bid)
    assert (await a.delete(f"/api/trips/{t}/bookings/{bid}")).status_code == 204
    r = await a.post(f"/api/trips/{t}/bookings", {"id": bid, "type": "train"})
    assert r.status_code == 409, r.text


async def test_sync_create_retry_stays_idempotent(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    bid = new_id()
    body = {"trip_id": t, "type": "train", "provider": "Renfe"}
    first = (await push(a, change("bookings", bid, body))).json()["results"][0]
    retry = (await push(a, change("bookings", bid, body))).json()["results"][0]
    assert first["status"] == "applied", first
    assert retry["status"] == "applied", retry
    assert retry["row"]["id"] == bid and retry["row"]["version"] == first["row"]["version"]
