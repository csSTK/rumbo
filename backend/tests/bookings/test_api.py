import uuid

from sqlalchemy.ext.asyncio import AsyncSession

from tests.bookings.conftest import (
    new_booking,
    new_id,
    new_shared_place,
    new_stop,
    new_trip,
)
from tests.helpers.bookings import invite


async def test_create_get_list_roundtrip(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await new_booking(
        a,
        t,
        type="flight",
        provider="TAP",
        confirmation_code="ABC123",
        starts_at="2027-05-01T08:00:00+00:00",
        ends_at="2027-05-01T10:00:00+00:00",
        price_minor=12000,
        currency="EUR",
        details={"flight_number": "TP123", "seat": "12A"},
    )
    assert b["version"] == 1 and b["source"] == "manual" and b["trip_id"] == t
    assert b["has_attachment"] is False and "attachment_key" not in b
    assert b["details"] == {"flight_number": "TP123", "seat": "12A"}
    got = await a.get(f"/api/trips/{t}/bookings/{b['id']}")
    assert got.status_code == 200 and got.json() == b
    listed = await a.get(f"/api/trips/{t}/bookings")
    assert [x["id"] for x in listed.json()] == [b["id"]]


async def test_list_orders_by_starts_at_then_created_at(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    late = await new_booking(a, t, starts_at="2027-05-03T08:00:00+00:00")
    early = await new_booking(a, t, starts_at="2027-05-01T08:00:00+00:00")
    undated = await new_booking(a, t)  # nulls last (created_at ties inside one test transaction)
    ids = [x["id"] for x in (await a.get(f"/api/trips/{t}/bookings")).json()]
    assert ids == [early["id"], late["id"], undated["id"]]


async def test_create_with_client_id_and_duplicate(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    bid = new_id()
    b = await new_booking(a, t, id=bid)
    assert b["id"] == bid
    r = await a.post(f"/api/trips/{t}/bookings", {"id": bid, "type": "train"})
    assert r.status_code == 409


async def test_blank_optional_strings_become_null(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await new_booking(a, t, provider="   ", confirmation_code="", details={"seat": " "})
    assert b["provider"] is None and b["confirmation_code"] is None
    assert "seat" not in b["details"]
    r = await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"provider": "  Renfe  "})
    assert r.json()["provider"] == "Renfe"
    r = await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"provider": " "})
    assert r.json()["provider"] is None


async def test_validation_rejects_bad_input(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    url = f"/api/trips/{t}/bookings"
    bad = [
        {"type": "spaceship"},
        {"type": "train", "price_minor": 100},  # price without currency
        {"type": "train", "currency": "EUR"},
        {"type": "train", "price_minor": -1, "currency": "EUR"},
        {"type": "train", "currency": "XXX", "price_minor": 1},
        {
            "type": "train",
            "starts_at": "2027-05-02T08:00:00+00:00",
            "ends_at": "2027-05-01T08:00:00+00:00",
        },
        {"type": "train", "starts_at": "2027-05-02T08:00:00"},  # naive instant
        {"type": "train", "unknown": 1},
        {"type": "train", "attachment_key": "a" * 32},
        {"type": "train", "source": "email"},
        {"type": "flight", "details": {}},  # flight_number required
        {"type": "train", "details": {"flight_number": "X"}},  # wrong type's field
        {"type": "accommodation", "details": {"check_in_time": "15:00:00+01:00"}},  # aware
    ]
    for body in bad:
        r = await a.post(url, body)
        assert r.status_code == 422, body


async def test_check_in_time_naive_is_accepted(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await new_booking(a, t, type="accommodation", details={"check_in_time": "15:00"})
    assert b["details"] == {"check_in_time": "15:00:00"}


async def test_stop_must_be_live_stop_of_same_trip(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t1, t2 = await new_trip(a), await new_trip(a)
    stop = await new_stop(a, db_session, t1)
    other = await new_stop(a, db_session, t2)
    b = await new_booking(a, t1, stop_id=stop)
    assert b["stop_id"] == stop
    for sid in (other, new_id()):
        assert (
            await a.post(f"/api/trips/{t1}/bookings", {"type": "train", "stop_id": sid})
        ).status_code == 422
        assert (
            await a.patch(f"/api/trips/{t1}/bookings/{b['id']}", {"stop_id": sid})
        ).status_code == 422
    r = await a.patch(f"/api/trips/{t1}/bookings/{b['id']}", {"stop_id": None})
    assert r.status_code == 200 and r.json()["stop_id"] is None


async def test_deleted_stop_is_rejected(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    stop = await new_stop(a, db_session, t)
    assert (await a.delete(f"/api/trips/{t}/stops/{stop}")).status_code == 204
    r = await a.post(f"/api/trips/{t}/bookings", {"type": "train", "stop_id": stop})
    assert r.status_code == 422


async def test_place_ids_must_exist(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    place = await new_shared_place(db_session)
    b = await new_booking(a, t, start_place_id=place, end_place_id=place)
    assert b["start_place_id"] == place and b["end_place_id"] == place
    assert (
        await a.post(f"/api/trips/{t}/bookings", {"type": "train", "start_place_id": new_id()})
    ).status_code == 422
    assert (
        await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"end_place_id": new_id()})
    ).status_code == 422


async def test_patch_updates_and_bumps_version(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await new_booking(a, t, provider="Renfe", details={"seat": "1"})
    r = await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"confirmation_code": "X1"})
    j = r.json()
    assert r.status_code == 200 and j["version"] == 2 and j["confirmation_code"] == "X1"
    assert j["provider"] == "Renfe"  # untouched fields stay
    r = await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"details": {"seat": "2"}})
    assert r.json()["details"] == {"seat": "2"}
    # details are validated against the (possibly new) type
    r = await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"type": "flight"})
    assert r.status_code == 422
    r = await a.patch(
        f"/api/trips/{t}/bookings/{b['id']}",
        {"type": "flight", "details": {"flight_number": "TP1"}},
    )
    assert r.status_code == 200 and r.json()["type"] == "flight"
    assert (await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"type": None})).status_code == 422
    assert (
        await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"price_minor": 5})
    ).status_code == 422


async def test_bare_type_change_resets_details_instead_of_validating_old_ones(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await new_booking(a, t, type="flight", details={"flight_number": "TP1"})
    # The flight number belongs to the flight; a PATCH that only changes the type starts from {}.
    r = await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"type": "train"})
    assert r.status_code == 200, r.text
    assert r.json()["type"] == "train" and r.json()["details"] == {}
    c = await new_booking(a, t, details={"seat": "61"})
    r = await a.patch(f"/api/trips/{t}/bookings/{c['id']}", {"type": "accommodation"})
    assert r.status_code == 200, r.text
    assert r.json()["type"] == "accommodation" and r.json()["details"] == {}


async def test_type_change_with_details_validates_the_provided_details(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await new_booking(a, t, details={"seat": "61"})
    r = await a.patch(
        f"/api/trips/{t}/bookings/{b['id']}",
        {"type": "flight", "details": {"seat": "61"}},
    )
    assert r.status_code == 422
    r = await a.patch(
        f"/api/trips/{t}/bookings/{b['id']}",
        {"type": "flight", "details": {"flight_number": "TP1"}},
    )
    assert r.status_code == 200 and r.json()["details"] == {"flight_number": "TP1"}


async def test_delete_is_soft(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    from rumbo.bookings.models import Booking

    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await new_booking(a, t)
    assert (await a.delete(f"/api/trips/{t}/bookings/{b['id']}")).status_code == 204
    assert (await a.get(f"/api/trips/{t}/bookings/{b['id']}")).status_code == 404
    assert (await a.get(f"/api/trips/{t}/bookings")).json() == []
    assert (
        await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"provider": "x"})
    ).status_code == 404
    assert (await a.delete(f"/api/trips/{t}/bookings/{b['id']}")).status_code == 404
    row = await db_session.get(Booking, uuid.UUID(b["id"]), populate_existing=True)
    assert row is not None and row.deleted_at is not None and row.version == 2


async def test_roles(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("o@example.com")
    editor = await make_actor("e@example.com")
    viewer = await make_actor("v@example.com")
    t = await new_trip(owner)
    await invite(owner, t, "e@example.com", "editor")
    await invite(owner, t, "v@example.com", "viewer")
    b = await new_booking(owner, t)
    assert (await editor.post(f"/api/trips/{t}/bookings", {"type": "bus"})).status_code == 201
    assert (
        await editor.patch(f"/api/trips/{t}/bookings/{b['id']}", {"provider": "x"})
    ).status_code == 200
    assert (await viewer.get(f"/api/trips/{t}/bookings")).status_code == 200
    assert (await viewer.get(f"/api/trips/{t}/bookings/{b['id']}")).status_code == 200
    assert (await viewer.post(f"/api/trips/{t}/bookings", {"type": "bus"})).status_code == 403
    assert (
        await viewer.patch(f"/api/trips/{t}/bookings/{b['id']}", {"provider": "x"})
    ).status_code == 403
    assert (await viewer.delete(f"/api/trips/{t}/bookings/{b['id']}")).status_code == 403


async def test_non_members_get_404_everywhere(make_actor) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("o@example.com")
    other = await make_actor("x@example.com")
    t = await new_trip(owner)
    own_trip = await new_trip(other)  # a member of *another* trip
    b = await new_booking(owner, t)
    base = f"/api/trips/{t}/bookings"
    one = f"{base}/{b['id']}"
    assert (await other.get(base)).status_code == 404
    assert (await other.post(base, {"type": "bus"})).status_code == 404
    assert (await other.get(one)).status_code == 404
    assert (await other.patch(one, {"provider": "x"})).status_code == 404
    assert (await other.delete(one)).status_code == 404
    # the booking id under the caller's own trip is not found either
    mine = f"/api/trips/{own_trip}/bookings/{b['id']}"
    assert (await other.get(mine)).status_code == 404
    assert (await other.patch(mine, {"provider": "x"})).status_code == 404
    assert (await other.delete(mine)).status_code == 404
    assert (await other.get(f"{mine}/attachment")).status_code == 404
    # untouched
    assert (await owner.get(one)).json()["provider"] is None


async def test_requires_sign_in(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    a.client.cookies.clear()
    assert (await a.get(f"/api/trips/{t}/bookings")).status_code == 401
