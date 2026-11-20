import json
from datetime import UTC, date, datetime

from rumbo.assistant.prompts import SYSTEM_PROMPT
from rumbo.assistant.tools import ToolContext, run_tool
from rumbo.auth.models import User
from rumbo.bookings.models import Booking
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day, Place, RouteLeg, Stop, Trip, TripMember


async def _setup(db, user_email="a@example.com"):  # type: ignore[no-untyped-def]
    user = User(email=user_email)
    db.add(user)
    await db.flush()
    origin = Place(
        name="Berlin", location=(13.4, 52.5), country_code="DE", timezone="Europe/Berlin"
    )
    dest = Place(name="Tokyo", location=(139.7, 35.7), country_code="JP", timezone="Asia/Tokyo")
    db.add_all([origin, dest])
    await db.flush()
    trip = Trip(
        title="Japan",
        travel_style="city_trip",
        start_date=date(2026, 5, 1),
        end_date=date(2026, 5, 3),
        origin_place_id=origin.id,
    )
    db.add(trip)
    await db.flush()
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    days = [Day(trip_id=trip.id, position=i, title=f"D{i}") for i in range(3)]
    db.add_all(days)
    await db.flush()
    stop = Stop(day_id=days[2].id, position=0, place_id=dest.id, kind="sight")
    db.add(stop)
    await db.flush()
    return user, trip, days, origin, dest, stop


def _ctx(db, user, trip):  # type: ignore[no-untyped-def]
    return ToolContext(
        db=db,
        access=TripAccess(trip=trip, user=user, role="owner"),
        geocoder=None,  # type: ignore[arg-type]
    )


async def test_get_trip_returns_the_origin_name(db_session) -> None:
    user, trip, *_ = await _setup(db_session)
    r = await run_tool(_ctx(db_session, user, trip), "get_trip", {})
    assert not r.is_error
    assert json.loads(r.content)["origin"] == "Berlin"


async def test_get_trip_has_no_origin_key_without_origin(db_session) -> None:
    user, trip, *_ = await _setup(db_session)
    trip.origin_place_id = None
    await db_session.flush()
    r = await run_tool(_ctx(db_session, user, trip), "get_trip", {})
    assert "origin" not in json.loads(r.content)


async def test_get_day_returns_overnight_flight_rows_with_local_times(db_session) -> None:
    user, trip, days, origin, dest, _ = await _setup(db_session)
    db_session.add(
        Booking(
            trip_id=trip.id,
            type="flight",
            confirmation_code="SECRETCODE",
            price_minor=123456,
            currency="EUR",
            provider="SecretAir",
            details={"flight_number": "LH 716"},
            starts_at=datetime(2026, 5, 1, 20, 0, tzinfo=UTC),  # 22:00 Berlin
            ends_at=datetime(2026, 5, 2, 8, 0, tzinfo=UTC),  # 17:00 Tokyo
            start_place_id=origin.id,
            end_place_id=dest.id,
        )
    )
    await db_session.flush()
    ctx = _ctx(db_session, user, trip)
    r0 = await run_tool(ctx, "get_day", {"day_id": str(days[0].id)})
    rows = json.loads(r0.content)["transport"]
    assert len(rows) == 1
    assert rows[0]["kind"] == "flight" and rows[0]["number"] == "LH 716"
    assert rows[0]["from"] == "Berlin" and rows[0]["to"] == "Tokyo"
    assert rows[0]["departs"].startswith("2026-05-01T22:00") and "+02:00" in rows[0]["departs"]
    assert rows[0]["arrives"].startswith("2026-05-02T17:00") and "+09:00" in rows[0]["arrives"]
    assert rows[0]["overnight"] is True
    r1 = await run_tool(ctx, "get_day", {"day_id": str(days[1].id)})
    row1 = json.loads(r1.content)["transport"][0]
    assert row1["overnight"] is False
    r2 = await run_tool(ctx, "get_day", {"day_id": str(days[2].id)})
    assert json.loads(r2.content)["transport"] == []
    for banned in ("SECRETCODE", "123456", "SecretAir", "confirmation", "price"):
        assert banned not in r0.content + r1.content


async def test_get_day_ignores_other_trips_bookings(db_session) -> None:
    user, trip, days, origin, dest, _ = await _setup(db_session)
    _, other, *_rest = await _setup(db_session, "b@example.com")
    db_session.add(
        Booking(
            trip_id=other.id,
            type="flight",
            starts_at=datetime(2026, 5, 1, 8, 0, tzinfo=UTC),
            ends_at=datetime(2026, 5, 1, 10, 0, tzinfo=UTC),
            start_place_id=origin.id,
            end_place_id=dest.id,
        )
    )
    await db_session.flush()
    r = await run_tool(_ctx(db_session, user, trip), "get_day", {"day_id": str(days[0].id)})
    assert json.loads(r.content)["transport"] == []


async def test_get_route_leg_tolerates_origin_legs(db_session) -> None:
    user, trip, days, origin, dest, stop = await _setup(db_session)
    db_session.add(
        RouteLeg(
            trip_id=trip.id,
            from_stop_id=None,
            to_stop_id=stop.id,
            origin_end="start",
            mode="drive",
            distance_m=1000,
            duration_s=60,
            computed_at=datetime.now(UTC),
        )
    )
    await db_session.flush()
    r = await run_tool(
        _ctx(db_session, user, trip),
        "get_route_leg",
        {"from_stop_id": str(stop.id), "to_stop_id": str(stop.id)},
    )
    assert r.is_error  # no consecutive leg, but no crash on the null-stop leg


def test_prompt_says_transport_is_fixed() -> None:
    assert "transport" in SYSTEM_PROMPT.lower() and "overlap" in SYSTEM_PROMPT.lower()
