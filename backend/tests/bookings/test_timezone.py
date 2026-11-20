"""Per-booking IANA timezone: stored, validated, defaulted from the linked place."""

from sqlalchemy.ext.asyncio import AsyncSession

from tests.bookings.conftest import Actor, new_booking, new_shared_place, new_stop, new_trip


async def test_timezone_defaults_from_start_place(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    place = await new_shared_place(db_session)  # Europe/Lisbon
    b = await new_booking(a, t, type="train", start_place_id=place)
    assert b["timezone"] == "Europe/Lisbon"


async def test_timezone_defaults_from_stop_place(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    stop = await new_stop(a, db_session, t)
    b = await new_booking(a, t, stop_id=stop)
    assert b["timezone"] == "Europe/Lisbon"


async def test_explicit_timezone_wins_over_place(make_actor, db_session: AsyncSession) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    place = await new_shared_place(db_session)
    b = await new_booking(a, t, start_place_id=place, timezone="Atlantic/Azores")
    assert b["timezone"] == "Atlantic/Azores"


async def test_timezone_is_null_without_a_place(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    assert (await new_booking(a, t))["timezone"] is None


async def test_rejects_unknown_timezone(make_actor) -> None:  # type: ignore[no-untyped-def]
    a: Actor = await make_actor("a@example.com")
    t = await new_trip(a)
    r = await a.post(f"/api/trips/{t}/bookings", {"type": "other", "timezone": "Mars/Base"})
    assert r.status_code == 422
    ok = await new_booking(a, t)
    r = await a.patch(f"/api/trips/{t}/bookings/{ok['id']}", {"timezone": "../etc/passwd"})
    assert r.status_code == 422


async def test_patch_sets_and_clears_timezone(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await new_trip(a)
    b = await new_booking(a, t)
    r = await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"timezone": "Asia/Tokyo"})
    assert r.status_code == 200 and r.json()["timezone"] == "Asia/Tokyo"
    r = await a.patch(f"/api/trips/{t}/bookings/{b['id']}", {"timezone": None})
    assert r.status_code == 200 and r.json()["timezone"] is None
