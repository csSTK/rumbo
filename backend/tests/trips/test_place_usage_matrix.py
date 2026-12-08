"""One place-usage rule (trips/places.py) for every caller, with the stop exception.

Per caller: an unused private place, a private place only another trip references and a place the
trip itself references. Strict callers refuse the first two; stops allow the unused one.
"""

import uuid
from collections.abc import Awaitable, Callable

import pytest

from rumbo.trips.models import Trip
from tests.helpers.polls import shared_place
from tests.helpers.trips import _day, _place, _stop, _trip

Attach = Callable[..., Awaitable[int]]


async def _destination(actor, db, trip: str, place: str) -> int:  # type: ignore[no-untyped-def]
    return (await actor.patch(f"/api/trips/{trip}", {"destination_place_id": place})).status_code


async def _stay(actor, db, trip: str, place: str) -> int:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip}/stays", {"place_id": place, "nights": 1})
    return r.status_code


async def _lodging(actor, db, trip: str, place: str) -> int:  # type: ignore[no-untyped-def]
    day = (await _day(actor, trip))["id"]
    r = await actor.post(f"/api/trips/{trip}/lodgings", {"place_id": place, "day_ids": [day]})
    return r.status_code


async def _booking(actor, db, trip: str, place: str) -> int:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip}/bookings", {"type": "train", "start_place_id": place})
    return r.status_code


async def _poll(actor, db, trip: str, place: str) -> int:  # type: ignore[no-untyped-def]
    ok = await shared_place(db)
    r = await actor.post(
        f"/api/trips/{trip}/polls", {"question": "Where?", "place_ids": [ok, place]}
    )
    return r.status_code


async def _wishlist(actor, db, trip: str, place: str) -> int:  # type: ignore[no-untyped-def]
    return (await actor.post(f"/api/trips/{trip}/wishlist", {"place_id": place})).status_code


async def _stop_at(actor, db, trip: str, place: str) -> int:  # type: ignore[no-untyped-def]
    day = (await _day(actor, trip))["id"]
    return (
        await actor.post(f"/api/trips/{trip}/days/{day}/stops", {"place_id": place})
    ).status_code


async def _origin(actor, db, trip: str, place: str) -> int:  # type: ignore[no-untyped-def]
    return (await actor.patch(f"/api/trips/{trip}", {"origin_place_id": place})).status_code


STRICT: dict[str, Attach] = {
    "destination": _destination,
    "stay": _stay,
    "lodging": _lodging,
    "booking": _booking,
    "poll": _poll,
    "wishlist": _wishlist,
    "origin": _origin,
}


@pytest.mark.parametrize("caller", list(STRICT))
async def test_strict_caller_refuses_unused_private_place(caller, make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    private = await _place(db_session, "Unused")
    assert await STRICT[caller](a, db_session, t, private) == 422


@pytest.mark.parametrize("caller", list(STRICT))
async def test_strict_caller_refuses_private_place_of_another_trip(  # type: ignore[no-untyped-def]
    caller, make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t1, t2 = await _trip(a), await _trip(a)
    private = await _place(db_session, "Elsewhere")
    await _stop(a, t1, (await _day(a, t1))["id"], private)
    assert await STRICT[caller](a, db_session, t2, private) == 422


@pytest.mark.parametrize("caller", list(STRICT))
async def test_strict_caller_accepts_place_used_by_this_trip(
    caller, make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    private = await _place(db_session, "Mine")
    await _stop(a, t, (await _day(a, t))["id"], private)
    assert await STRICT[caller](a, db_session, t, private) in (200, 201)


async def test_stop_allows_unused_private_place(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    assert await _stop_at(a, db_session, t, await _place(db_session, "Fresh")) == 201


async def test_stop_refuses_private_place_of_another_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t1, t2 = await _trip(a), await _trip(a)
    private = await _place(db_session, "Elsewhere")
    await _stop(a, t1, (await _day(a, t1))["id"], private)
    assert await _stop_at(a, db_session, t2, private) == 422


async def test_stop_accepts_place_used_by_this_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _trip(a)
    private = await _place(db_session, "Mine")
    await _stop(a, t, (await _day(a, t))["id"], private)
    assert await _stop_at(a, db_session, t, private) == 201


async def test_trip_destination_makes_a_private_place_usable_for_its_own_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t, other = await _trip(a), await _trip(a)
    private = await _place(db_session, "Dest")
    trip = await db_session.get(Trip, uuid.UUID(t))
    assert trip is not None
    trip.destination_place_id = uuid.UUID(private)
    await db_session.commit()
    assert await _booking(a, db_session, t, private) == 201
    assert await _destination(a, db_session, t, private) == 200
    assert await _booking(a, db_session, other, private) == 422


ALL_CALLERS: dict[str, Attach] = {**STRICT, "stop": _stop_at}


@pytest.mark.parametrize("caller", list(ALL_CALLERS))
async def test_other_user_cannot_attach_a_private_place_only_another_users_trip_references(  # type: ignore[no-untyped-def]
    caller, make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    ta = await _trip(a)
    private = await _place(db_session, "A's secret")
    await _stop(a, ta, (await _day(a, ta))["id"], private)
    tb = await _trip(b)
    assert await ALL_CALLERS[caller](b, db_session, tb, private) == 422


async def _stay_ok(actor, trip: str, place: str) -> bool:  # type: ignore[no-untyped-def]
    # Seed the place through a stop (the way a private place first enters a trip), add the stay,
    # then delete the stop so that only the stay references the place.
    day = (await _day(actor, trip))["id"]
    s = await _stop(actor, trip, day, place)
    r = await actor.post(f"/api/trips/{trip}/stays", {"place_id": place, "nights": 1})
    if r.status_code != 201:
        return False
    return (await actor.delete(f"/api/trips/{trip}/stops/{s['id']}")).status_code == 204


async def test_place_referenced_only_by_a_stay_is_usable_for_its_own_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t, other = await _trip(a), await _trip(a)
    private = await _place(db_session, "Stay only")
    assert await _stay_ok(a, t, private)
    assert await _booking(a, db_session, t, private) == 201
    assert await _booking(a, db_session, other, private) == 422
