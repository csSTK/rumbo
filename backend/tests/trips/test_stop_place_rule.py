"""A stop may use a shared-cache place, a place its trip already uses, or an unused private one."""

import uuid

from rumbo.trips.models import Place, Stay, Trip
from tests.helpers.trips import _day, _place, _stop, _trip


async def _cached(db_session) -> str:  # type: ignore[no-untyped-def]
    place = Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    return str(place.id)


async def _foreign_private(make_actor, db_session) -> str:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    t = await _trip(owner)
    d = await _day(owner, t)
    p = await _place(db_session, "Secret")
    await _stop(owner, t, d["id"], p)
    return p


async def test_create_rejects_private_place_used_by_another_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    p = await _foreign_private(make_actor, db_session)
    b = await make_actor("b@example.com")
    t = await _trip(b)
    d = await _day(b, t)
    r = await b.post(f"/api/trips/{t}/days/{d['id']}/stops", {"place_id": p})
    assert r.status_code == 422, r.text


async def test_update_rejects_private_place_used_by_another_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    p = await _foreign_private(make_actor, db_session)
    b = await make_actor("b@example.com")
    t = await _trip(b)
    d = await _day(b, t)
    own = await _place(db_session, "Own")
    s = await _stop(b, t, d["id"], own)
    r = await b.patch(f"/api/trips/{t}/stops/{s['id']}", {"place_id": p})
    assert r.status_code == 422, r.text


async def test_create_rejects_private_place_that_is_another_trips_destination(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    p = await _place(db_session, "Dest")
    ot = await _trip(owner)
    trip = await db_session.get(Trip, uuid.UUID(ot))
    assert trip is not None
    trip.destination_place_id = uuid.UUID(p)
    await db_session.commit()
    b = await make_actor("b@example.com")
    t = await _trip(b)
    d = await _day(b, t)
    r = await b.post(f"/api/trips/{t}/days/{d['id']}/stops", {"place_id": p})
    assert r.status_code == 422, r.text


async def test_allows_unused_private_cached_and_same_trip_places(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    b = await make_actor("b@example.com")
    t = await _trip(b)
    d = await _day(b, t)
    unused = await _place(db_session, "Unused")
    cached = await _cached(db_session)
    s1 = await _stop(b, t, d["id"], unused)
    await _stop(b, t, d["id"], cached)
    await _stop(b, t, d["id"], unused)  # already used by this trip
    other = await _place(db_session, "Other")
    r = await b.patch(f"/api/trips/{t}/stops/{s1['id']}", {"place_id": other})
    assert r.status_code == 200, r.text


async def test_rejects_place_only_used_by_foreign_stay(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    owner = await make_actor("owner@example.com")
    t0 = await _trip(owner)
    p = await _place(db_session, "StayPlace")
    db_session.add(Stay(trip_id=uuid.UUID(t0), place_id=uuid.UUID(p), position=0, nights=2))
    await db_session.commit()
    b = await make_actor("b@example.com")
    t = await _trip(b)
    d = await _day(b, t)
    r = await b.post(f"/api/trips/{t}/days/{d['id']}/stops", {"place_id": p})
    assert r.status_code == 422, r.text


async def test_private_place_in_another_trips_wishlist_is_refused_for_a_stop(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    from rumbo.wishlist.models import WishlistItem

    a = await make_actor("a@example.com")
    ta = await _trip(a)
    p = await _place(db_session, "Wished")
    db_session.add(WishlistItem(trip_id=uuid.UUID(ta), place_id=uuid.UUID(p), position=0))
    await db_session.commit()
    b = await make_actor("b@example.com")
    tb = await _trip(b)
    d = await _day(b, tb)
    r = await b.post(f"/api/trips/{tb}/days/{d['id']}/stops", {"place_id": p})
    assert r.status_code == 422, r.text
    d2 = await _day(a, ta)
    r = await a.post(f"/api/trips/{ta}/days/{d2['id']}/stops", {"place_id": p})
    assert r.status_code == 201, r.text
