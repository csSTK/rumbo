import uuid
from datetime import UTC, datetime

import pytest

from rumbo.trips.models import Lodging, Place
from tests.helpers.trips import _days, _place, _stop, _trip
from tests.trips.test_stays_api import _cached, _stay


async def _lodging(actor, trip: str, place: str, day_ids: list[str], **body) -> dict:  # type: ignore[no-untyped-def]
    r = await actor.post(
        f"/api/trips/{trip}/lodgings", {"place_id": place, "day_ids": day_ids, **body}
    )
    assert r.status_code == 201, r.text
    return r.json()


async def _setup(make_actor, db_session, nights: int = 4, email: str = "a@example.com"):  # type: ignore[no-untyped-def]
    a = await make_actor(email)
    t = await _trip(a)
    place = await _cached(db_session)
    await _stay(a, t, place, nights)
    days = [d["id"] for d in await _days(a, t)]
    return a, t, place, days


async def _booking(actor, trip: str, type_: str = "accommodation") -> str:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip}/bookings", {"type": type_})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _day_lodging(actor, trip: str) -> list[str | None]:  # type: ignore[no-untyped-def]
    return [d["lodging_id"] for d in await _days(actor, trip)]


async def _live_ids(a, t) -> list[str]:  # type: ignore[no-untyped-def]
    return [x["id"] for x in (await a.get(f"/api/trips/{t}/lodgings")).json()]


async def _row(db_session, lodging_id: str) -> Lodging:  # type: ignore[no-untyped-def]
    row = await db_session.get(Lodging, uuid.UUID(lodging_id))
    await db_session.refresh(row)
    return row


async def test_create_list_update_delete_lodging(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, place, days = await _setup(make_actor, db_session)
    other = await _cached(db_session, "Hotel X")
    lod = await _lodging(a, t, place, days[:2], notes="Check in 15:00")
    assert lod["day_ids"] == days[:2] and lod["place_id"] == place
    assert lod["place"]["name"] == "Lisboa" and lod["notes"] == "Check in 15:00"
    assert lod["version"] == 1
    assert await _day_lodging(a, t) == [lod["id"]] * 2 + [None] * 2
    assert await _live_ids(a, t) == [lod["id"]]

    r = await a.patch(
        f"/api/trips/{t}/lodgings/{lod['id']}",
        {"place_id": other, "day_ids": days[1:3], "notes": "x"},
    )
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["place_id"] == other and body["day_ids"] == days[1:3] and body["version"] == 2
    assert await _day_lodging(a, t) == [None, lod["id"], lod["id"], None]

    r = await a.patch(f"/api/trips/{t}/lodgings/{lod['id']}", {"day_ids": days[1:4]})
    assert r.status_code == 200 and r.json()["version"] == 3

    assert (await a.delete(f"/api/trips/{t}/lodgings/{lod['id']}")).status_code == 204
    assert await _day_lodging(a, t) == [None] * 4
    assert await _live_ids(a, t) == []
    assert (
        await a.patch(f"/api/trips/{t}/lodgings/{lod['id']}", {"notes": "y"})
    ).status_code == 404


async def test_create_with_reused_client_id_conflicts(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, place, days = await _setup(make_actor, db_session)
    lid = str(uuid.uuid4())
    await _lodging(a, t, place, days[:1], id=lid)
    r = await a.post(
        f"/api/trips/{t}/lodgings", {"id": lid, "place_id": place, "day_ids": days[2:3]}
    )
    assert r.status_code == 409


async def test_rejects_empty_non_consecutive_foreign_or_deleted_days(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/lodgings"
    assert (await a.post(url, {"place_id": place, "day_ids": []})).status_code == 422
    r = await a.post(url, {"place_id": place, "day_ids": [days[0], days[2]]})
    assert r.status_code == 422
    r = await a.post(url, {"place_id": place, "day_ids": [days[0], days[0]]})
    assert r.status_code == 422
    r = await a.post(url, {"place_id": place, "day_ids": [str(uuid.uuid4())]})
    assert r.status_code == 422
    b = await make_actor("b@example.com")
    tb = await _trip(b)
    await _stay(b, tb, place, 1)
    foreign = (await _days(b, tb))[0]["id"]
    assert (await a.post(url, {"place_id": place, "day_ids": [foreign]})).status_code == 422
    await a.delete(f"/api/trips/{t}/days/{days[3]}")
    assert (await a.post(url, {"place_id": place, "day_ids": [days[3]]})).status_code == 422
    # out of order but consecutive is fine
    r = await a.post(url, {"place_id": place, "day_ids": [days[1], days[0]]})
    assert r.status_code == 201 and r.json()["day_ids"] == [days[0], days[1]]


async def test_day_in_another_lodging_conflicts_unless_replace(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    first = await _lodging(a, t, place, days[:2])
    url = f"/api/trips/{t}/lodgings"
    r = await a.post(url, {"place_id": place, "day_ids": days[1:3]})
    assert r.status_code == 409
    assert await _day_lodging(a, t) == [first["id"]] * 2 + [None] * 2
    r = await a.post(url, {"place_id": place, "day_ids": days[1:3], "replace": True})
    assert r.status_code == 201
    second = r.json()
    assert await _day_lodging(a, t) == [first["id"], second["id"], second["id"], None]
    got = (await a.get(url)).json()
    assert {x["id"]: x["day_ids"] for x in got} == {
        first["id"]: days[:1],
        second["id"]: days[1:3],
    }
    # moving the only day of a lodging away soft-deletes it
    third = await _lodging(a, t, place, days[3:])
    r = await a.patch(f"{url}/{third['id']}", {"day_ids": days[:1]})
    assert r.status_code == 409
    r = await a.patch(f"{url}/{third['id']}", {"day_ids": days[:1], "replace": True})
    assert r.status_code == 200
    assert first["id"] not in await _live_ids(a, t)
    assert (await _row(db_session, first["id"])).deleted_at is not None


async def test_rejects_foreign_or_deleted_private_place(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, _place_id, days = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/lodgings"
    private = await _place(db_session)  # user-created, used by nothing
    assert (await a.post(url, {"place_id": private, "day_ids": days[:1]})).status_code == 422
    r = await a.post(url, {"place_id": str(uuid.uuid4()), "day_ids": days[:1]})
    assert r.status_code == 422
    gone = await _cached(db_session, "Gone")
    place = await db_session.get(Place, uuid.UUID(gone))
    place.deleted_at = datetime.now(UTC)
    await db_session.commit()
    assert (await a.post(url, {"place_id": gone, "day_ids": days[:1]})).status_code == 422
    # a private place used by a live stop of this trip is fine
    await _stop(a, t, days[0], private)
    assert (await a.post(url, {"place_id": private, "day_ids": days[:1]})).status_code == 201


async def test_lodging_place_counts_as_used_by_the_trip(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, _p, days = await _setup(make_actor, db_session)
    private = await _place(db_session, "Created by sync")
    db_session.add(Lodging(trip_id=uuid.UUID(t), place_id=uuid.UUID(private)))
    await db_session.commit()
    r = await a.post(f"/api/trips/{t}/stays", {"place_id": private, "nights": 1})
    assert r.status_code == 201, r.text


async def test_booking_must_be_a_live_lodging_booking_of_this_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    url = f"/api/trips/{t}/lodgings"
    for type_ in ("accommodation", "campsite"):
        b = await _booking(a, t, type_)
        r = await a.post(url, {"place_id": place, "day_ids": [days[0]], "booking_id": b})
        assert r.status_code == 201 and r.json()["booking_id"] == b
        await a.delete(f"{url}/{r.json()['id']}")
    train = await _booking(a, t, "train")
    r = await a.post(url, {"place_id": place, "day_ids": [days[0]], "booking_id": train})
    assert r.status_code == 422
    other = await make_actor("b@example.com")
    tb = await _trip(other)
    foreign = await _booking(other, tb)
    r = await a.post(url, {"place_id": place, "day_ids": [days[0]], "booking_id": foreign})
    assert r.status_code == 422
    deleted = await _booking(a, t)
    await a.delete(f"/api/trips/{t}/bookings/{deleted}")
    r = await a.post(url, {"place_id": place, "day_ids": [days[0]], "booking_id": deleted})
    assert r.status_code == 422
    lod = await _lodging(a, t, place, [days[0]])
    r = await a.patch(f"{url}/{lod['id']}", {"booking_id": train})
    assert r.status_code == 422
    ok = await _booking(a, t)
    r = await a.patch(f"{url}/{lod['id']}", {"booking_id": ok})
    assert r.status_code == 200 and r.json()["booking_id"] == ok
    r = await a.patch(f"{url}/{lod['id']}", {"booking_id": None})
    assert r.status_code == 200 and r.json()["booking_id"] is None


async def test_viewer_reads_but_cannot_write_and_foreign_trip_is_404(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    lod = await _lodging(a, t, place, days[:1])
    v = await make_actor("v@example.com")
    assert (await a.invite(t, "v@example.com", "viewer")).status_code == 201
    url = f"/api/trips/{t}/lodgings"
    assert (await v.get(url)).status_code == 200
    assert (await v.post(url, {"place_id": place, "day_ids": days[2:3]})).status_code == 403
    assert (await v.patch(f"{url}/{lod['id']}", {"notes": "x"})).status_code == 403
    assert (await v.delete(f"{url}/{lod['id']}")).status_code == 403
    stranger = await make_actor("s@example.com")
    assert (await stranger.get(url)).status_code == 404
    r = await stranger.post(url, {"place_id": place, "day_ids": days[:1]})
    assert r.status_code == 404
    assert (await stranger.delete(f"{url}/{lod['id']}")).status_code == 404
    # a lodging of another trip is 404 under my trip
    tb = await _trip(stranger)
    assert (await stranger.delete(f"/api/trips/{tb}/lodgings/{lod['id']}")).status_code == 404


async def test_day_patch_sets_and_clears_lodging_id(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, place, days = await _setup(make_actor, db_session)
    lod = await _lodging(a, t, place, days[:2])
    r = await a.patch(f"/api/trips/{t}/days/{days[2]}", {"lodging_id": lod["id"]})
    assert r.status_code == 200 and r.json()["lodging_id"] == lod["id"]
    r = await a.patch(f"/api/trips/{t}/days/{days[2]}", {"lodging_id": None})
    assert r.json()["lodging_id"] is None
    b = await make_actor("b@example.com")
    tb = await _trip(b)
    await _stay(b, tb, place, 1)
    foreign = await _lodging(b, tb, place, [(await _days(b, tb))[0]["id"]])
    r = await a.patch(f"/api/trips/{t}/days/{days[2]}", {"lodging_id": foreign["id"]})
    assert r.status_code == 422
    r = await a.patch(f"/api/trips/{t}/days/{days[2]}", {"lodging_id": str(uuid.uuid4())})
    assert r.status_code == 422
    await a.delete(f"/api/trips/{t}/lodgings/{lod['id']}")
    r = await a.patch(f"/api/trips/{t}/days/{days[2]}", {"lodging_id": lod["id"]})
    assert r.status_code == 422


async def test_day_patch_moving_last_day_away_soft_deletes_lodging(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    one = await _lodging(a, t, place, days[:1])
    two = await _lodging(a, t, place, days[1:2])
    r = await a.patch(f"/api/trips/{t}/days/{days[0]}", {"lodging_id": two["id"]})
    assert r.status_code == 200
    assert await _live_ids(a, t) == [two["id"]]
    assert (await _row(db_session, one["id"])).deleted_at is not None


async def test_deleting_the_last_day_of_a_lodging_soft_deletes_it(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    lod = await _lodging(a, t, place, days[:2])
    await a.delete(f"/api/trips/{t}/days/{days[0]}")
    assert await _live_ids(a, t) == [lod["id"]]  # one day left: kept
    assert (await a.get(f"/api/trips/{t}/lodgings")).json()[0]["day_ids"] == [days[1]]
    await a.delete(f"/api/trips/{t}/days/{days[1]}")
    assert await _live_ids(a, t) == []
    row = await _row(db_session, lod["id"])
    assert row.deleted_at is not None and row.version > 1


async def test_shrinking_a_stay_soft_deletes_only_emptied_lodgings(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    stay = (await a.get(f"/api/trips/{t}/stays")).json()[0]
    keep = await _lodging(a, t, place, days[:2])
    drop = await _lodging(a, t, place, days[3:])
    mid = await _lodging(a, t, place, days[2:3])
    r = await a.patch(f"/api/trips/{t}/stays/{stay['id']}", {"nights": 3})
    assert r.status_code == 200
    assert set(await _live_ids(a, t)) == {keep["id"], mid["id"]}
    assert (await _row(db_session, drop["id"])).deleted_at is not None
    await a.patch(f"/api/trips/{t}/stays/{stay['id']}", {"nights": 1})
    assert await _live_ids(a, t) == [keep["id"]]  # keeps its remaining day
    await a.patch(f"/api/trips/{t}/stays/{stay['id']}", {"nights": 5})
    assert await _live_ids(a, t) == [keep["id"]]


async def test_deleting_a_stay_with_days_soft_deletes_lodgings_but_keeping_days_keeps_them(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session, nights=2)
    stay = (await a.get(f"/api/trips/{t}/stays")).json()[0]
    lod = await _lodging(a, t, place, days)
    assert (await a.delete(f"/api/trips/{t}/stays/{stay['id']}")).status_code == 204
    assert await _live_ids(a, t) == [lod["id"]]
    assert await _day_lodging(a, t) == [lod["id"]] * 2

    a2, t2, place2, days2 = await _setup(make_actor, db_session, 2, "c@example.com")
    stay2 = (await a2.get(f"/api/trips/{t2}/stays")).json()[0]
    lod2 = await _lodging(a2, t2, place2, days2)
    r = await a2.delete(f"/api/trips/{t2}/stays/{stay2['id']}?delete_days=true")
    assert r.status_code == 204
    assert await _live_ids(a2, t2) == []
    assert (await _row(db_session, lod2["id"])).deleted_at is not None


async def test_openapi_exposes_lodging_endpoints(make_actor) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    spec = a.app.openapi()  # the served route is off unless RUMBO_API_DOCS
    assert "/api/trips/{trip_id}/lodgings/{lodging_id}" in spec["paths"]
    assert "lodging_id" in spec["components"]["schemas"]["DayOut"]["properties"]


async def test_day_patch_rejects_joining_a_non_adjacent_day(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    lod = await _lodging(a, t, place, days[:2])
    r = await a.patch(f"/api/trips/{t}/days/{days[3]}", {"lodging_id": lod["id"]})
    assert r.status_code == 422
    await db_session.rollback()  # the request's session ends without commit
    assert (await _day_lodging(a, t))[3] is None
    r = await a.patch(f"/api/trips/{t}/days/{days[2]}", {"lodging_id": lod["id"]})
    assert r.status_code == 200


async def test_day_patch_rejects_removing_a_middle_day(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    lod = await _lodging(a, t, place, days[:3])
    r = await a.patch(f"/api/trips/{t}/days/{days[1]}", {"lodging_id": None})
    assert r.status_code == 422
    await db_session.rollback()  # the request's session ends without commit
    assert await _day_lodging(a, t) == [lod["id"]] * 3 + [None]
    r = await a.patch(f"/api/trips/{t}/days/{days[2]}", {"lodging_id": None})  # an end day is fine
    assert r.status_code == 200


async def test_day_move_cannot_split_a_lodging(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, place, days = await _setup(make_actor, db_session)
    lod = await _lodging(a, t, place, days[:3])
    r = await a.patch(f"/api/trips/{t}/days/{days[1]}", {"position": 3})
    assert r.status_code == 422
    await db_session.rollback()  # the request's session ends without commit
    assert await _day_lodging(a, t) == [lod["id"]] * 3 + [None]
    r = await a.patch(f"/api/trips/{t}/days/{days[3]}", {"position": 1})  # into the middle
    assert r.status_code == 422
    await db_session.rollback()  # the request's session ends without commit
    r = await a.patch(f"/api/trips/{t}/days/{days[0]}", {"position": 2})  # within the lodging
    assert r.status_code == 200


async def test_deleting_a_middle_day_keeps_the_lodging_consecutive(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    lod = await _lodging(a, t, place, days[:3])
    assert (await a.delete(f"/api/trips/{t}/days/{days[1]}")).status_code == 204
    assert await _day_lodging(a, t) == [lod["id"], lod["id"], None]


async def test_soft_deleting_a_linked_booking_clears_the_lodging_link(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    b = await _booking(a, t)
    lod = await _lodging(a, t, place, days[:1], booking_id=b)
    other = await _lodging(a, t, place, days[1:2])
    assert (await a.delete(f"/api/trips/{t}/bookings/{b}")).status_code == 204
    row = await _row(db_session, lod["id"])
    assert row.booking_id is None and row.version == lod["version"] + 1
    assert (await _row(db_session, other["id"])).version == other["version"]
    got = (await a.get(f"/api/trips/{t}/lodgings")).json()
    assert [x["booking_id"] for x in got if x["id"] == lod["id"]] == [None]


async def test_retyping_a_linked_booking_clears_the_lodging_link(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a, t, place, days = await _setup(make_actor, db_session)
    b = await _booking(a, t)
    keep = await _booking(a, t, "campsite")
    lod = await _lodging(a, t, place, days[:1], booking_id=b)
    kept = await _lodging(a, t, place, days[1:2], booking_id=keep)
    r = await a.patch(f"/api/trips/{t}/bookings/{keep}", {"type": "accommodation"})
    assert r.status_code == 200, r.text
    assert (await _row(db_session, kept["id"])).booking_id == uuid.UUID(keep)
    r = await a.patch(f"/api/trips/{t}/bookings/{b}", {"type": "train"})
    assert r.status_code == 200, r.text
    row = await _row(db_session, lod["id"])
    assert row.booking_id is None and row.version == lod["version"] + 1


async def test_service_commit_false_writes_in_the_callers_transaction(  # type: ignore[no-untyped-def]
    db_session,
) -> None:
    from fastapi import HTTPException
    from sqlalchemy import select

    from rumbo.auth.models import User
    from rumbo.trips import lodgings_service
    from rumbo.trips.access import TripAccess
    from rumbo.trips.itinerary_schemas import LodgingCreate, LodgingUpdate
    from rumbo.trips.models import Day, Trip

    user = User(email="svc-lodging@example.com")
    trip = Trip(title="Iberia", travel_style="city_trip")
    place = await db_session.get(Place, uuid.UUID(await _cached(db_session)))
    assert place is not None
    db_session.add_all([user, trip])
    await db_session.flush()
    days = [Day(trip_id=trip.id, position=i) for i in range(3)]
    db_session.add_all(days)
    await db_session.flush()
    access = TripAccess(trip=trip, user=user, role="owner")
    day_ids = [d.id for d in days]

    first = await lodgings_service.create_lodging(
        db_session,
        access,
        LodgingCreate(place_id=place.id, day_ids=day_ids[:2]),
        commit=False,
    )
    await lodgings_service.update_lodging(
        db_session, access, first.id, LodgingUpdate(notes="late"), commit=False
    )
    # a clash on the id raises 409 but leaves the caller's transaction usable
    with pytest.raises(HTTPException) as exc:
        await lodgings_service.create_lodging(
            db_session,
            access,
            LodgingCreate(id=first.id, place_id=place.id, day_ids=day_ids[2:]),
            commit=False,
        )
    assert exc.value.status_code == 409
    await lodgings_service.delete_lodging(db_session, access, first.id, commit=False)
    assert (
        await db_session.scalar(select(Lodging.deleted_at).where(Lodging.id == first.id))
    ) is not None

    second = await lodgings_service.create_lodging(
        db_session, access, LodgingCreate(place_id=place.id, day_ids=day_ids[:1]), commit=False
    )
    await db_session.rollback()  # the caller's rollback undoes everything: nothing was committed
    assert await db_session.get(Lodging, second.id) is None
    assert await db_session.get(Lodging, first.id) is None
