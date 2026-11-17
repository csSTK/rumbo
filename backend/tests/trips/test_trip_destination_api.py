import uuid
from datetime import UTC, datetime

from sqlalchemy import select

from rumbo.integrations.routing import get_router
from rumbo.trips.models import Day, Place, Stop
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.trips import _day, _place, _stop, _trip
from tests.trips.test_sharing import _anon, _share


async def _cached(db_session, name: str = "Lisboa", **kwargs) -> Place:  # type: ignore[no-untyped-def]
    place = Place(
        name=name,
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
        **kwargs,
    )
    db_session.add(place)
    await db_session.commit()
    return place


async def test_create_get_patch_round_trips_destination(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    r = await a.post(
        "/api/trips",
        {"title": "City", "travel_style": "city_trip", "destination_place_id": str(place.id)},
    )
    assert r.status_code == 201, r.text
    assert r.json()["destination_place_id"] == str(place.id)
    tid = r.json()["id"]
    assert (await a.get(f"/api/trips/{tid}")).json()["destination_place_id"] == str(place.id)
    assert (await a.get("/api/trips")).json()[0]["destination_place_id"] == str(place.id)
    other = await _cached(db_session, "Porto")
    r = await a.patch(f"/api/trips/{tid}", {"destination_place_id": str(other.id)})
    assert r.json()["destination_place_id"] == str(other.id)
    r = await a.patch(f"/api/trips/{tid}", {"destination_place_id": None})
    assert r.status_code == 200 and r.json()["destination_place_id"] is None


async def test_destination_defaults_to_null_and_untouched_by_other_patch(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    assert (await a.get(f"/api/trips/{tid}")).json()["destination_place_id"] is None
    place = await _cached(db_session)
    await a.patch(f"/api/trips/{tid}", {"destination_place_id": str(place.id)})
    r = await a.patch(f"/api/trips/{tid}", {"title": "Renamed"})
    assert r.json()["destination_place_id"] == str(place.id)


async def test_unknown_deleted_or_private_destination_is_422(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    gone = await _cached(db_session, "Gone", deleted_at=datetime.now(UTC))
    # A private place used by a stop of someone else's trip.
    b_trip = await _trip(b)
    b_day = await _day(b, b_trip)
    private = await _place(db_session, "Secret")
    await _stop(b, b_trip, b_day["id"], private)
    for bad in (str(uuid.uuid4()), str(gone.id), private):
        r = await a.post(
            "/api/trips", {"title": "x", "travel_style": "city_trip", "destination_place_id": bad}
        )
        assert r.status_code == 422, (bad, r.text)
        tid = await _trip(a)
        r = await a.patch(f"/api/trips/{tid}", {"destination_place_id": bad})
        assert r.status_code == 422, (bad, r.text)
        assert (await a.get(f"/api/trips/{tid}")).json()["destination_place_id"] is None


async def test_private_place_used_by_own_trip_is_a_valid_destination(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    day = await _day(a, tid)
    mine = await _place(db_session, "Mine")
    await _stop(a, tid, day["id"], mine)
    r = await a.patch(f"/api/trips/{tid}", {"destination_place_id": mine})
    assert r.status_code == 200 and r.json()["destination_place_id"] == mine


async def test_public_view_includes_destination_name_coordinates_and_bbox(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    place = await _cached(db_session)
    tid = await _trip(a, destination_place_id=str(place.id))
    token = await _share(a, tid)
    body = (await _anon(a).get(f"/api/shared/{token}")).json()
    assert body["trip"]["destination"] == {
        "name": "Lisboa",
        "longitude": -9.14,
        "latitude": 38.72,
        "bbox": None,
    }
    assert str(place.id) not in str(body)


async def test_public_view_destination_is_null_without_one(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    tid = await _trip(a)
    token = await _share(a, tid)
    body = (await _anon(a).get(f"/api/shared/{token}")).json()
    assert body["trip"]["destination"] is None


async def test_copy_keeps_destination(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    place = await _cached(db_session)
    tid = await _trip(a, destination_place_id=str(place.id))
    token = await _share(a, tid)
    c = await make_actor("c@example.com")
    c.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await c.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    assert r.json()["destination_place_id"] == str(place.id)


async def test_copy_clones_private_destination(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    tid = await _trip(a)
    day = await _day(a, tid)
    mine = await _place(db_session, "Mine")
    await _stop(a, tid, day["id"], mine)
    await a.patch(f"/api/trips/{tid}", {"destination_place_id": mine})
    token = await _share(a, tid)
    c = await make_actor("c@example.com")
    c.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await c.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    dest = r.json()["destination_place_id"]
    assert dest is not None and dest != mine
    new_trip = r.json()["id"]
    stop_places = list(
        await db_session.scalars(
            select(Stop.place_id)
            .join(Day, Day.id == Stop.day_id)
            .where(Day.trip_id == uuid.UUID(new_trip), Stop.deleted_at.is_(None))
        )
    )
    # One clone shared by the stop and the destination.
    assert [str(p) for p in stop_places] == [dest]
    place = await db_session.scalar(select(Place).where(Place.id == uuid.UUID(dest)))
    assert place is not None and place.name == "Mine"
    r = await c.patch(f"/api/trips/{new_trip}", {"destination_place_id": dest})
    assert r.status_code == 200, r.text


async def test_unchanged_destination_is_not_revalidated(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    day = await _day(a, tid)
    mine = await _place(db_session, "Mine")
    stop = await _stop(a, tid, day["id"], mine)
    assert (await a.patch(f"/api/trips/{tid}", {"destination_place_id": mine})).status_code == 200
    assert (await a.delete(f"/api/trips/{tid}/stops/{stop['id']}")).status_code == 204
    r = await a.patch(f"/api/trips/{tid}", {"destination_place_id": mine, "title": "Again"})
    assert r.status_code == 200, r.text
    assert r.json()["destination_place_id"] == mine
