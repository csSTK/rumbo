import uuid
from datetime import UTC, datetime

from rumbo.trips.models import Place
from tests.helpers.sync import _id, change, ids, pull, push, seed, trip_change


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


async def test_push_and_pull_carry_destination(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    t = _id()
    r = await push(a, trip_change(t, destination_place_id=str(place.id)))
    assert r.json()["results"][0]["status"] == "applied", r.text
    rows = (await pull(a))["trips"]
    assert [x["destination_place_id"] for x in rows if x["id"] == t] == [str(place.id)]
    r = await push(a, trip_change(t, base=1, destination_place_id=None))
    assert r.json()["results"][0]["status"] == "applied", r.text
    rows = (await pull(a))["trips"]
    assert [x["destination_place_id"] for x in rows if x["id"] == t] == [None]


async def test_pull_includes_destination_place_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place_id = str((await _cached(db_session)).id)
    t = _id()
    await push(a, trip_change(t, destination_place_id=place_id))
    assert place_id in ids((await pull(a))["places"])


async def test_invalid_destination_is_rejected_per_row(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    gone_id = str((await _cached(db_session, "Gone", deleted_at=datetime.now(UTC))).id)
    sb = await seed(b)  # b's private place
    t_ok = _id()
    r = await push(
        a,
        trip_change(_id(), destination_place_id=str(uuid.uuid4())),
        trip_change(_id(), destination_place_id=gone_id),
        trip_change(_id(), destination_place_id=sb["place"]),
        trip_change(t_ok),
    )
    results = r.json()["results"]
    assert [x["status"] for x in results] == ["rejected"] * 3 + ["applied"], r.text
    r = await push(a, trip_change(t_ok, base=1, destination_place_id=str(uuid.uuid4())))
    assert r.json()["results"][0]["status"] == "rejected"
    r = await push(a, trip_change(t_ok, base=1, destination_place_id=sb["place"]))
    assert r.json()["results"][0]["status"] == "rejected"


async def test_destination_can_be_a_private_place_used_by_a_stop_of_the_trip(
    make_actor, db_session
) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    s = await seed(a)
    r = await push(a, trip_change(s["trip"], base=1, destination_place_id=s["place"]))
    assert r.json()["results"][0]["status"] == "applied", r.text
    rows = (await pull(a))["trips"]
    assert [x["destination_place_id"] for x in rows if x["id"] == s["trip"]] == [s["place"]]
    # Unchanged destination is accepted even after its only stop is gone.
    # Deleting s1 repositions s2, bumping its version to 2.
    for stop, base in ((s["s1"], 1), (s["s2"], 2)):
        r = await push(a, change("stops", stop, base=base, deleted=True))
        assert r.json()["results"][0]["status"] == "applied", r.text
    r = await push(
        a, trip_change(s["trip"], base=2, title="Again", destination_place_id=s["place"])
    )
    assert r.json()["results"][0]["status"] == "applied", r.text


async def test_pull_carries_place_bbox(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session, bbox=(-9.3, 38.6, -8.9, 38.9))
    t = _id()
    await push(a, trip_change(t, destination_place_id=str(place.id)))
    [row] = [p for p in (await pull(a))["places"] if p["id"] == str(place.id)]
    assert row["bbox"] == [-9.3, 38.6, -8.9, 38.9]


async def test_pull_place_without_bbox_has_null(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session)
    await push(a, trip_change(_id(), destination_place_id=str(place.id)))
    [row] = [p for p in (await pull(a))["places"] if p["id"] == str(place.id)]
    assert row["bbox"] is None


async def test_pull_carries_the_names_per_language(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    place = await _cached(db_session, "Munich")
    place.names = {"en": "Munich", "de": "München"}
    await db_session.commit()
    await push(a, trip_change(_id(), destination_place_id=str(place.id)))
    [row] = [p for p in (await pull(a))["places"] if p["id"] == str(place.id)]
    assert row["name"] == "Munich"
    assert row["names"] == {"en": "Munich", "de": "München"}
