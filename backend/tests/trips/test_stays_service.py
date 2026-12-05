import uuid

from sqlalchemy import select

from rumbo.auth.models import User
from rumbo.trips import stays_service
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import StayCreate
from rumbo.trips.models import Place, Trip
from tests.helpers.trips import _day, _days, _trip
from tests.trips.test_stays_api import _cached, _layout, _stay, _stays, _trip_row


async def _dated(a, start: str, n: int) -> str:  # type: ignore[no-untyped-def]
    t = await _trip(a, start_date=start, end_date=start)
    for _ in range(n):
        await _day(a, t)
    return t


async def test_stay_fills_stayless_days_before_adding_days(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _dated(a, "2027-05-01", 5)
    place = await _cached(db_session)
    before = [d["id"] for d in await _days(a, t)]
    assert len(before) == 5
    s = await _stay(a, t, place, 3)
    days = await _days(a, t)
    assert [d["id"] for d in days] == before
    assert _layout(days) == [s["id"]] * 3 + [None] * 2
    assert (await _trip_row(a, t))["end_date"] == "2027-05-05"


async def test_stay_takes_the_run_after_an_existing_stay_and_appends_the_rest(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _dated(a, "2027-05-01", 5)
    place = await _cached(db_session)
    first = await _stay(a, t, place, 2)
    ids = [d["id"] for d in await _days(a, t)]
    assert _layout(await _days(a, t)) == [first["id"]] * 2 + [None] * 3
    s = await _stay(a, t, place, 4)
    days = await _days(a, t)
    assert [d["id"] for d in days[:5]] == ids
    assert _layout(days) == [first["id"]] * 2 + [s["id"]] * 4
    assert [d["position"] for d in days] == list(range(6))
    assert (await _trip_row(a, t))["end_date"] == "2027-05-06"


async def test_stay_positions_follow_day_order_when_filling(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    t = await _dated(a, "2027-05-01", 6)
    place = await _cached(db_session)
    first = await _stay(a, t, place, 2)
    second = await _stay(a, t, place, 2, position=0)
    stays = await _stays(a, t)
    assert [x["id"] for x in stays] == [first["id"], second["id"]]
    assert [x["position"] for x in stays] == [0, 1]
    days = await _days(a, t)
    assert _layout(days) == [first["id"]] * 2 + [second["id"]] * 2 + [None] * 2


async def test_stay_does_not_take_a_travel_day_covered_by_transport(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _dated(a, "2027-05-01", 4)
    place = await _cached(db_session)
    ham = Place(
        name="Hamburg",
        location=(10.0, 53.5),
        country_code="DE",
        timezone="Europe/Berlin",
        external_ref="t:ham",
    )
    pek = Place(
        name="Beijing",
        location=(116.4, 39.9),
        country_code="CN",
        timezone="Asia/Shanghai",
        external_ref="t:pek",
    )
    db_session.add_all([ham, pek])
    await db_session.commit()
    r = await a.post(
        f"/api/trips/{t}/bookings",
        {
            "type": "flight",
            "starts_at": "2027-05-01T17:40:00Z",
            "ends_at": "2027-05-02T02:55:00Z",
            "start_place_id": str(ham.id),
            "end_place_id": str(pek.id),
            "details": {"flight_number": "LH720"},
        },
    )
    assert r.status_code == 201, r.text
    before = [d["id"] for d in await _days(a, t)]
    s = await _stay(a, t, place, 2)
    days = await _days(a, t)
    assert [d["id"] for d in days[:4]] == before
    assert _layout(days) == [None, None, s["id"], s["id"]]


async def test_stay_without_opt_in_appends_days_on_a_dated_trip(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _dated(a, "2027-05-01", 3)
    place = await _cached(db_session)
    trip = await db_session.get(Trip, uuid.UUID(t))
    user = await db_session.scalar(select(User).where(User.email == "a@example.com"))
    assert trip is not None and user is not None
    access = TripAccess(trip=trip, user=user, role="owner")
    out = await stays_service.create_stay(
        db_session, access, None, StayCreate(place_id=uuid.UUID(place), nights=2), commit=False
    )
    await db_session.commit()
    assert _layout(await _days(a, t)) == [None] * 3 + [str(out.id)] * 2


async def test_short_run_before_a_later_stay_takes_the_run_and_shifts_later_days(  # type: ignore[no-untyped-def]
    make_actor, db_session
) -> None:
    a = await make_actor("a@example.com")
    t = await _dated(a, "2027-05-01", 4)
    place = await _cached(db_session)
    first = await _stay(a, t, place, 1)
    last = await _stay(a, t, place, 1)
    days = await _days(a, t)
    r = await a.patch(f"/api/trips/{t}/days/{days[1]['id']}", {"position": 3})
    assert r.status_code == 200, r.text
    assert _layout(await _days(a, t)) == [first["id"], None, None, last["id"]]
    mid = await _stay(a, t, place, 4)
    days = await _days(a, t)
    assert _layout(days) == [first["id"]] + [mid["id"]] * 4 + [last["id"]]
    assert [d["position"] for d in days] == list(range(6))
    assert [x["id"] for x in await _stays(a, t)] == [first["id"], mid["id"], last["id"]]
    assert (await _trip_row(a, t))["end_date"] == "2027-05-06"
