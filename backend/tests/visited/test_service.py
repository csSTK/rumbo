from datetime import UTC, date, datetime

import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth import service as auth_service
from rumbo.auth.models import User
from rumbo.bookings.models import Booking, BookingTraveller
from rumbo.common.geo import haversine_m
from rumbo.trips.models import (
    Day,
    DayAbsence,
    Lodging,
    Place,
    RouteLeg,
    Stay,
    Stop,
    Trip,
    TripMember,
)
from rumbo.visited.schemas import VisitedOut
from rumbo.visited.service import compute_visited

TODAY = date(2027, 1, 1)
NOW = datetime(2026, 1, 1, tzinfo=UTC)

LISBON = (-9.14, 38.72)
PORTO = (-8.61, 41.15)
MADRID = (-3.70, 40.42)
PARIS = (2.35, 48.85)
BERLIN = (13.40, 52.52)
TOKYO = (139.69, 35.69)


class World:
    def __init__(self, db: AsyncSession) -> None:
        self.db = db
        self.places: dict[str, Place] = {}

    async def user(self, email: str) -> User:
        user = await auth_service.get_or_create_user(self.db, email)
        await self.db.flush()
        return user

    async def place(self, name: str, country: str, lonlat: tuple[float, float]) -> Place:
        if name not in self.places:
            tz = "Asia/Tokyo" if country == "JP" else "UTC"
            place = Place(name=name, location=lonlat, country_code=country, timezone=tz)
            self.db.add(place)
            await self.db.flush()
            self.places[name] = place
        return self.places[name]

    async def trip(
        self,
        title: str,
        style: str,
        start: date | None,
        members: list[User],
        *,
        flag: bool = True,
    ) -> Trip:
        trip = Trip(title=title, travel_style=style, start_date=start)
        self.db.add(trip)
        await self.db.flush()
        for i, m in enumerate(members):
            self.db.add(
                TripMember(
                    trip_id=trip.id,
                    user_id=m.id,
                    role="owner" if i == 0 else "editor",
                    count_in_visited=flag,
                )
            )
        await self.db.flush()
        return trip

    async def day(self, trip: Trip, position: int, **kw: object) -> Day:
        day = Day(trip_id=trip.id, position=position, **kw)
        self.db.add(day)
        await self.db.flush()
        return day

    async def stop(self, day: Day, position: int, place: Place, *, deleted: bool = False) -> Stop:
        stop = Stop(day_id=day.id, position=position, place_id=place.id)
        if deleted:
            stop.deleted_at = NOW
        self.db.add(stop)
        await self.db.flush()
        return stop

    async def leg(
        self,
        trip: Trip,
        a: Stop,
        b: Stop,
        metres: int,
        mode: str = "drive",
        *,
        deleted: bool = False,
    ) -> None:
        leg = RouteLeg(
            trip_id=trip.id,
            from_stop_id=a.id,
            to_stop_id=b.id,
            mode=mode,
            distance_m=metres,
            duration_s=60,
            computed_at=NOW,
        )
        if deleted:
            leg.deleted_at = NOW
        self.db.add(leg)
        await self.db.flush()

    async def booking(
        self,
        trip: Trip,
        kind: str,
        start: Place,
        end: Place,
        when: datetime,
        travellers: list[User] | None = None,
        *,
        deleted: bool = False,
    ) -> Booking:
        b = Booking(
            trip_id=trip.id,
            type=kind,
            start_place_id=start.id,
            end_place_id=end.id,
            starts_at=when,
            timezone="UTC",
        )
        if deleted:
            b.deleted_at = NOW
        self.db.add(b)
        await self.db.flush()
        for t in travellers or []:
            self.db.add(BookingTraveller(booking_id=b.id, trip_id=trip.id, user_id=t.id))
        await self.db.flush()
        return b


@pytest.fixture
def world(db_session: AsyncSession) -> World:
    return World(db_session)


async def _seed(w: World) -> tuple[User, User, dict[str, Trip]]:
    me, other = await w.user("me@example.com"), await w.user("other@example.com")
    lisbon = await w.place("Lisbon", "PT", LISBON)
    porto = await w.place("Porto", "PT", PORTO)
    madrid = await w.place("Madrid", "ES", MADRID)
    paris = await w.place("Paris", "FR", PARIS)
    berlin = await w.place("Berlin", "DE", BERLIN)
    tokyo = await w.place("Tokyo", "JP", TOKYO)
    trips: dict[str, Trip] = {}

    # Road trip over New Year: Dec 30, Dec 31, Jan 1 (today), Jan 2 (future).
    road = trips["road"] = await w.trip("Iberia", "road_trip", date(2026, 12, 30), [me, other])
    d0, d1, d2, d3 = [await w.day(road, i) for i in range(4)]
    a, b = await w.stop(d0, 0, lisbon), await w.stop(d0, 1, porto)
    await w.leg(road, a, b, 300_000)
    await w.stop(d0, 2, paris, deleted=True)
    p1 = await w.stop(d1, 0, porto)
    p2, m2 = await w.stop(d2, 0, porto), await w.stop(d2, 1, madrid)
    await w.leg(road, p2, m2, 500_000)
    await w.leg(road, p1, p1, 111_000, deleted=True)
    m3, l3 = await w.stop(d3, 0, madrid), await w.stop(d3, 1, lisbon)
    await w.leg(road, m3, l3, 600_000)

    # City trip with a walking leg.
    city = trips["city"] = await w.trip("Berlin", "city_trip", date(2026, 6, 1), [me])
    c0 = await w.day(city, 0)
    s1, s2 = await w.stop(c0, 0, berlin), await w.stop(c0, 1, berlin)
    await w.leg(city, s1, s2, 2_000, "walk")

    # Backpacking trip with a flight Lisbon -> Tokyo.
    back = trips["back"] = await w.trip("Japan", "backpacking", date(2026, 3, 10), [me, other])
    stay = Stay(trip_id=back.id, place_id=tokyo.id, position=0, nights=2)
    w.db.add(stay)
    await w.db.flush()
    await w.day(back, 0, stay_id=stay.id)
    await w.day(back, 1, stay_id=stay.id)
    await w.booking(back, "flight", lisbon, tokyo, datetime(2026, 3, 10, 8, tzinfo=UTC))

    trips["undated"] = await w.trip("Someday", "road_trip", None, [me])
    future = trips["future"] = await w.trip("Later", "city_trip", date(2027, 6, 1), [me])
    await w.stop(await w.day(future, 0), 0, paris)
    foreign = trips["foreign"] = await w.trip("Not mine", "city_trip", date(2026, 5, 1), [other])
    await w.stop(await w.day(foreign, 0), 0, paris)
    await w.db.flush()
    return me, other, trips


def _place_ids(out: VisitedOut) -> dict[str, set[str]]:
    return {p.name: {str(t) for t in p.trip_ids} for p in out.places}


async def test_multi_trip_fixture_gives_exact_stats(world: World) -> None:
    me, _, trips = await _seed(world)
    out = await compute_visited(world.db, me.id, TODAY)

    assert [c.code for c in out.countries] == ["DE", "ES", "JP", "PT"]
    assert sorted(p.name for p in out.places) == ["Berlin", "Lisbon", "Madrid", "Porto", "Tokyo"]
    assert {t.name for t in out.trips} == {"Iberia", "Berlin", "Japan"}
    assert out.stats.trips == 3
    assert out.stats.countries == 4
    assert out.stats.places == 5
    assert out.stats.nights == 3 + 1 + 2
    assert out.stats.km_driven == 800.0
    assert out.stats.first_trip is not None
    assert (out.stats.first_trip.name, out.stats.first_trip.date) == ("Japan", date(2026, 3, 10))
    assert out.stats.latest_trip is not None
    assert (out.stats.latest_trip.name, out.stats.latest_trip.date) == ("Iberia", date(2027, 1, 1))
    expected = haversine_m(LISBON, TOKYO) / 1000
    assert out.stats.km_other == pytest.approx(expected, abs=0.1)
    assert out.years == [2027, 2026]
    assert not _place_ids(out).get("Paris")
    assert str(trips["undated"].id) not in {str(t.id) for t in out.trips}


async def test_today_counts_and_tomorrow_does_not(world: World) -> None:
    me, _, _ = await _seed(world)
    out = await compute_visited(world.db, me.id, date(2026, 12, 31))
    iberia = next(t for t in out.trips if t.name == "Iberia")
    assert iberia.last_date == date(2026, 12, 31)
    assert "ES" not in {c for c in iberia.countries}
    out = await compute_visited(world.db, me.id, date(2027, 1, 2))
    assert next(t for t in out.trips if t.name == "Iberia").last_date == date(2027, 1, 2)
    assert out.stats.km_driven == 1400.0


async def test_absent_day_does_not_count_for_me_but_for_another_member(world: World) -> None:
    me, other, trips = await _seed(world)
    day2 = await world.db.scalar(
        select(Day).where(Day.trip_id == trips["road"].id, Day.position == 2)
    )
    assert day2 is not None
    world.db.add(DayAbsence(trip_id=trips["road"].id, day_id=day2.id, user_id=me.id))
    await world.db.flush()
    mine = await compute_visited(world.db, me.id, TODAY)
    theirs = await compute_visited(world.db, other.id, TODAY)
    assert "Madrid" not in {p.name for p in mine.places}
    assert mine.stats.km_driven == 300.0
    assert "Madrid" in {p.name for p in theirs.places}
    assert theirs.stats.km_driven == 800.0


async def test_deleted_rows_do_not_count(world: World) -> None:
    me = await world.user("me@example.com")
    lisbon = await world.place("Lisbon", "PT", LISBON)
    paris = await world.place("Paris", "FR", PARIS)
    trip = await world.trip("T", "road_trip", date(2026, 5, 1), [me])
    stay = Stay(trip_id=trip.id, place_id=paris.id, position=0, nights=1, deleted_at=NOW)
    lodging = Lodging(trip_id=trip.id, place_id=paris.id, deleted_at=NOW)
    world.db.add_all([stay, lodging])
    await world.db.flush()
    await world.day(trip, 0, stay_id=stay.id, lodging_id=lodging.id)
    deleted_day = await world.day(trip, 1)
    deleted_day.deleted_at = NOW
    await world.stop(deleted_day, 0, paris)
    await world.booking(
        trip, "flight", lisbon, paris, datetime(2026, 5, 1, tzinfo=UTC), deleted=True
    )
    out = await compute_visited(world.db, me.id, TODAY)
    assert out.countries == []
    assert out.places == []
    assert out.stats.km_other == 0.0
    # The one live day still counts as a night, so the trip is listed.
    assert out.stats.nights == 1


async def test_lodging_and_stay_places_with_kind_and_visits(world: World) -> None:
    me = await world.user("me@example.com")
    lisbon = await world.place("Lisbon", "PT", LISBON)
    porto = await world.place("Porto", "PT", PORTO)
    trip = await world.trip("T", "backpacking", date(2026, 5, 1), [me])
    stay = Stay(trip_id=trip.id, place_id=lisbon.id, position=0, nights=2)
    lodging = Lodging(trip_id=trip.id, place_id=porto.id)
    world.db.add_all([stay, lodging])
    await world.db.flush()
    d0 = await world.day(trip, 0, stay_id=stay.id, lodging_id=lodging.id)
    d1 = await world.day(trip, 1, stay_id=stay.id)
    await world.stop(d1, 0, lisbon)
    out = await compute_visited(world.db, me.id, TODAY)
    by_name = {p.name: p for p in out.places}
    assert by_name["Lisbon"].kind == "stay"
    assert [v.day_id for v in by_name["Lisbon"].visits] == [d0.id, d1.id]
    assert by_name["Porto"].kind == "lodging"
    assert by_name["Porto"].country == "PT"
    assert by_name["Porto"].trip_ids == [trip.id]


async def test_booking_for_another_traveller_adds_nothing(world: World) -> None:
    me, other, trips = await _seed(world)
    paris = world.places["Paris"]
    madrid = world.places["Madrid"]
    back = trips["back"]
    await world.booking(back, "train", madrid, paris, datetime(2026, 3, 12, tzinfo=UTC), [other])
    out = await compute_visited(world.db, me.id, TODAY)
    assert "FR" not in {c.code for c in out.countries}
    before = out.stats.km_other

    await world.booking(back, "train", madrid, paris, datetime(2026, 3, 12, tzinfo=UTC), [me])
    await world.booking(back, "bus", madrid, paris, datetime(2026, 3, 12, tzinfo=UTC))
    out = await compute_visited(world.db, me.id, TODAY)
    assert "FR" in {c.code for c in out.countries}
    assert out.stats.km_other == pytest.approx(
        before + 2 * haversine_m(MADRID, PARIS) / 1000, abs=0.2
    )


async def test_future_booking_and_non_transport_do_not_count(world: World) -> None:
    me, _, trips = await _seed(world)
    lisbon, paris = world.places["Lisbon"], world.places["Paris"]
    await world.booking(trips["back"], "flight", lisbon, paris, datetime(2027, 1, 2, tzinfo=UTC))
    await world.booking(
        trips["back"], "car_rental", lisbon, paris, datetime(2026, 3, 12, tzinfo=UTC)
    )
    out = await compute_visited(world.db, me.id, TODAY)
    assert "FR" not in {c.code for c in out.countries}


async def test_walking_legs_add_no_driven_km(world: World) -> None:
    me = await world.user("me@example.com")
    berlin = await world.place("Berlin", "DE", BERLIN)
    trip = await world.trip("C", "city_trip", date(2026, 6, 1), [me])
    day = await world.day(trip, 0)
    a, b = await world.stop(day, 0, berlin), await world.stop(day, 1, berlin)
    await world.leg(trip, a, b, 5_000, "walk")
    c = await world.stop(day, 2, berlin)
    await world.leg(trip, b, c, 7_000, "drive")  # a city trip never counts driving
    out = await compute_visited(world.db, me.id, TODAY)
    assert out.stats.km_driven == 0.0


async def test_count_in_visited_off_removes_trip_for_me_only(world: World) -> None:
    me, other, trips = await _seed(world)
    await world.db.execute(
        update(TripMember)
        .where(TripMember.trip_id == trips["road"].id, TripMember.user_id == me.id)
        .values(count_in_visited=False)
    )
    mine = await compute_visited(world.db, me.id, TODAY)
    theirs = await compute_visited(world.db, other.id, TODAY)
    assert "Iberia" not in {t.name for t in mine.trips}
    assert mine.stats.km_driven == 0.0
    assert "Iberia" in {t.name for t in theirs.trips}
    assert theirs.stats.km_driven == 800.0


async def test_new_year_trip_splits_by_year(world: World) -> None:
    me, _, trips = await _seed(world)
    out = await compute_visited(world.db, me.id, TODAY)
    iberia = next(t for t in out.trips if t.name == "Iberia")
    assert iberia.years == [2026, 2027]
    assert iberia.first_date == date(2026, 12, 30)
    assert iberia.last_date == date(2027, 1, 1)
    by_code = {c.code: c for c in out.countries}
    assert by_code["PT"].years == [2026, 2027]  # Porto on Jan 1
    assert by_code["ES"].years == [2027]
    assert by_code["PT"].trip_ids == sorted([trips["road"].id, trips["back"].id], key=str)
    porto = next(p for p in out.places if p.name == "Porto")
    assert porto.years == [2026, 2027]

    y26, y27 = out.stats_by_year[2026], out.stats_by_year[2027]
    assert (y26.nights, y27.nights) == (2 + 1 + 2, 1)
    assert (y26.km_driven, y27.km_driven) == (300.0, 500.0)
    assert y27.countries == 2  # PT, ES
    assert y27.trips == 1
    assert y27.first_trip is not None and y27.first_trip.date == date(2027, 1, 1)
    assert y26.latest_trip is not None and y26.latest_trip.date == date(2026, 12, 31)
    assert y26.km_other == pytest.approx(haversine_m(LISBON, TOKYO) / 1000, abs=0.1)
    assert y27.km_other == 0.0


async def test_other_users_trips_never_appear(world: World) -> None:
    me, other, _ = await _seed(world)
    stranger = await world.user("stranger@example.com")
    out = await compute_visited(world.db, stranger.id, TODAY)
    assert out == VisitedOut()
    mine = await compute_visited(world.db, me.id, TODAY)
    assert "Not mine" not in {t.name for t in mine.trips}
    theirs = await compute_visited(world.db, other.id, TODAY)
    assert "Not mine" in {t.name for t in theirs.trips}
    assert "FR" in {c.code for c in theirs.countries}


async def test_place_with_placeholder_country_adds_no_country(world: World) -> None:
    me = await world.user("me@example.com")
    sea = await world.place("Mid Atlantic", "ZZ", (-30.0, 30.0))
    trip = await world.trip("T", "road_trip", date(2026, 5, 1), [me])
    await world.stop(await world.day(trip, 0), 0, sea)
    out = await compute_visited(world.db, me.id, TODAY)
    assert out.countries == []
    assert out.stats.countries == 0
    assert [(p.name, p.country) for p in out.places] == [("Mid Atlantic", None)]
    assert out.trips[0].countries == []


async def test_booking_without_timezone_dates_in_the_start_place_zone(world: World) -> None:
    me = await world.user("me@example.com")
    tokyo = await world.place("Tokyo", "JP", TOKYO)  # zone Asia/Tokyo
    paris = await world.place("Paris", "FR", PARIS)
    trip = await world.trip("T", "backpacking", date(2026, 5, 1), [me])
    # 2027-01-01 20:00 UTC is already 2027-01-02 in Tokyo, so after TODAY.
    late = await world.booking(trip, "flight", tokyo, paris, datetime(2027, 1, 1, 20, tzinfo=UTC))
    late.timezone = None
    # 2026-12-31 20:00 UTC is 2027-01-01 in Tokyo: today, so it counts and dates the trip.
    early = await world.booking(trip, "train", tokyo, paris, datetime(2026, 12, 31, 20, tzinfo=UTC))
    early.timezone = None
    await world.db.flush()
    out = await compute_visited(world.db, me.id, TODAY)
    assert out.trips[0].last_date == date(2027, 1, 1)
    assert out.stats.km_other == pytest.approx(haversine_m(TOKYO, PARIS) / 1000, abs=0.1)

    early.starts_at = datetime(2027, 1, 1, 20, tzinfo=UTC)  # now both after TODAY in Tokyo
    await world.db.flush()
    out = await compute_visited(world.db, me.id, TODAY)
    assert out.trips == []
    assert out.stats.km_other == 0.0


async def test_soft_deleted_trip_is_excluded(world: World) -> None:
    me = await world.user("me@example.com")
    paris = await world.place("Paris", "FR", PARIS)
    trip = await world.trip("T", "city_trip", date(2026, 5, 1), [me])
    await world.stop(await world.day(trip, 0), 0, paris)
    assert [t.name for t in (await compute_visited(world.db, me.id, TODAY)).trips] == ["T"]
    trip.deleted_at = NOW
    await world.db.flush()
    assert await compute_visited(world.db, me.id, TODAY) == VisitedOut()
