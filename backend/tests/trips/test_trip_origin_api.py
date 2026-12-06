import uuid
from datetime import UTC, datetime

from rumbo.integrations.routing import get_router
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.trips import _day, _place, _stop, _trip
from tests.trips.test_sharing import _share
from tests.trips.test_trip_destination_api import _cached


async def test_create_get_patch_round_trips_origin(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    r = await a.post(
        "/api/trips",
        {"title": "Away", "travel_style": "road_trip", "origin_place_id": str(place.id)},
    )
    assert r.status_code == 201, r.text
    assert r.json()["origin_place_id"] == str(place.id)
    assert r.json()["origin"] == {
        "id": str(place.id),
        "name": "Lisboa",
        "lat": 38.72,
        "lon": -9.14,
        "timezone": "Europe/Lisbon",
    }
    tid = r.json()["id"]
    assert (await a.get(f"/api/trips/{tid}")).json()["origin"]["name"] == "Lisboa"
    assert (await a.get("/api/trips")).json()[0]["origin"]["name"] == "Lisboa"
    other = await _cached(db_session, "Porto")
    r = await a.patch(f"/api/trips/{tid}", {"origin_place_id": str(other.id)})
    assert r.json()["origin"]["name"] == "Porto"
    r = await a.patch(f"/api/trips/{tid}", {"origin_place_id": None})
    assert r.status_code == 200
    assert r.json()["origin_place_id"] is None and r.json()["origin"] is None


async def test_origin_defaults_to_null_and_survives_other_patch(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    tid = await _trip(a)
    assert (await a.get(f"/api/trips/{tid}")).json()["origin"] is None
    place = await _cached(db_session)
    await a.patch(f"/api/trips/{tid}", {"origin_place_id": str(place.id)})
    r = await a.patch(f"/api/trips/{tid}", {"title": "Renamed"})
    assert r.json()["origin_place_id"] == str(place.id)


async def test_unknown_deleted_or_foreign_private_origin_is_422(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    gone = await _cached(db_session, "Gone", deleted_at=datetime.now(UTC))
    b_trip = await _trip(b)
    b_day = await _day(b, b_trip)
    private = await _place(db_session, "Secret")
    await _stop(b, b_trip, b_day["id"], private)
    for bad in (str(uuid.uuid4()), str(gone.id), private):
        r = await a.post(
            "/api/trips", {"title": "x", "travel_style": "road_trip", "origin_place_id": bad}
        )
        assert r.status_code == 422, (bad, r.text)
        tid = await _trip(a)
        r = await a.patch(f"/api/trips/{tid}", {"origin_place_id": bad})
        assert r.status_code == 422, (bad, r.text)
        assert (await a.get(f"/api/trips/{tid}")).json()["origin_place_id"] is None


async def test_viewer_cannot_change_origin(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    original = await _cached(db_session)
    tid = await _trip(a, origin_place_id=str(original.id))
    assert (await a.invite(tid, "b@example.com", "viewer")).status_code == 201
    other = await _cached(db_session, "Porto")
    r = await b.patch(f"/api/trips/{tid}", {"origin_place_id": str(other.id)})
    assert r.status_code == 403, r.text
    r = await b.patch(f"/api/trips/{tid}", {"origin_place_id": None})
    assert r.status_code == 403, r.text
    for actor in (a, b):
        got = (await actor.get(f"/api/trips/{tid}")).json()
        assert got["origin_place_id"] == str(original.id)
        assert got["origin"]["name"] == "Lisboa"


async def test_foreign_trip_origin_is_hidden(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    tid = await _trip(a)
    place = await _cached(db_session)
    assert (await b.get(f"/api/trips/{tid}")).status_code == 404
    assert (
        await b.patch(f"/api/trips/{tid}", {"origin_place_id": str(place.id)})
    ).status_code == 404


async def test_copy_keeps_origin(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    place = await _cached(db_session)
    tid = await _trip(a, origin_place_id=str(place.id))
    token = await _share(a, tid)
    assert (
        await a.patch(f"/api/trips/{tid}/share-link", {"include_origin": True})
    ).status_code == 200
    c = await make_actor("c@example.com")
    c.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await c.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    assert r.json()["origin_place_id"] == str(place.id)
    assert r.json()["origin"]["name"] == "Lisboa"


async def test_copy_clones_private_origin(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    tid = await _trip(a)
    day = await _day(a, tid)
    mine = await _place(db_session, "Home")
    await _stop(a, tid, day["id"], mine)
    assert (await a.patch(f"/api/trips/{tid}", {"origin_place_id": mine})).status_code == 200
    token = await _share(a, tid)
    assert (
        await a.patch(f"/api/trips/{tid}/share-link", {"include_origin": True})
    ).status_code == 200
    c = await make_actor("c@example.com")
    c.app.dependency_overrides[get_router] = lambda: FakeRouter()
    r = await c.post(f"/api/shared/{token}/copy", {"start_date": "2028-01-10"})
    assert r.status_code == 201, r.text
    origin = r.json()["origin_place_id"]
    assert origin is not None and origin != mine
    assert r.json()["origin"]["name"] == "Home"
