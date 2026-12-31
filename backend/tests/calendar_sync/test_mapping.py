import uuid
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

import pytest
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.bookings.models import Booking, BookingTraveller
from rumbo.calendar_sync.content import load_sync_content
from rumbo.calendar_sync.mapping import (
    DesiredEvent,
    SyncBooking,
    SyncContent,
    SyncDay,
    SyncLodging,
    SyncStop,
    build_events,
)
from rumbo.journal.models import JournalEntry
from rumbo.notes.models import PrivateNote
from rumbo.trips.models import Day, Lodging, Place, Stay, Stop, Trip, TripMember

BERLIN = ZoneInfo("Europe/Berlin")
SENTINELS = [
    "CONF-SENTINEL-7Q",
    "PRICE-SENTINEL",
    "BOOKING-NOTE-SENTINEL",
    "STOP-NOTE-SENTINEL",
    "JOURNAL-SENTINEL",
    "PRIVATE-NOTE-SENTINEL",
    "TRAVELLER-SENTINEL",
    "ATTACHMENT-SENTINEL",
    "DAY-NOTE-SENTINEL",
    "LODGING-NOTE-SENTINEL",
    "STAY-NOTE-SENTINEL",
]


def _dt(value: date | datetime) -> datetime:
    assert isinstance(value, datetime)
    return value


def _place(name: str, tz: str, address: str | None = None) -> Place:
    return Place(name=name, location=(13.4, 52.5), country_code="DE", timezone=tz, address=address)


async def test_maps_a_fixture_trip_to_exactly_the_expected_events(db_session: AsyncSession) -> None:
    user = User(email="traveller-sentinel@example.com", display_name="TRAVELLER-SENTINEL")
    trip = Trip(
        title="Berlin",
        travel_style="city_trip",
        start_date=date(2026, 3, 28),
        daily_budget_minor=1234567,
    )
    db_session.add_all([user, trip])
    berlin = _place("Hotel Berlin", "Europe/Berlin", "Unter den Linden 1")
    museum = _place("Museum", "Europe/Berlin")
    lisbon = _place("Lisbon Airport", "Europe/Lisbon")
    db_session.add_all([berlin, museum, lisbon])
    await db_session.flush()
    db_session.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    stay = Stay(
        trip_id=trip.id, place_id=berlin.id, position=0, nights=2, notes="STAY-NOTE-SENTINEL"
    )
    lodging = Lodging(trip_id=trip.id, place_id=berlin.id, notes="LODGING-NOTE-SENTINEL")
    db_session.add_all([stay, lodging])
    await db_session.flush()
    titled = Day(
        trip_id=trip.id, position=0, title="Arrival", stay_id=stay.id, lodging_id=lodging.id
    )
    plain = Day(
        trip_id=trip.id,
        position=1,
        notes="DAY-NOTE-SENTINEL",
        stay_id=stay.id,
        lodging_id=lodging.id,
    )
    db_session.add_all([titled, plain])
    await db_session.flush()
    timed = Stop(
        day_id=plain.id, position=0, place_id=museum.id, planned_arrival=time(10, 0),
        duration_minutes=90, notes="STOP-NOTE-SENTINEL",
    )  # fmt: skip
    untimed = Stop(day_id=plain.id, position=1, place_id=museum.id)
    db_session.add_all([timed, untimed])
    flight = Booking(
        trip_id=trip.id,
        type="flight",
        provider="TAP",
        confirmation_code="CONF-SENTINEL-7Q",
        starts_at=datetime(2026, 3, 28, 6, 0, tzinfo=UTC),
        ends_at=datetime(2026, 3, 28, 9, 30, tzinfo=UTC),
        start_place_id=lisbon.id,
        end_place_id=berlin.id,
        price_minor=98765431,
        currency="EUR",
        details={
            "seat": "PRICE-SENTINEL",
            "note": "BOOKING-NOTE-SENTINEL",
            "flight_number": "LH714",
        },
        attachment_key="ATTACHMENT-SENTINEL/key.bin",
    )
    hotel_booking = Booking(  # accommodation bookings are not mapped themselves
        trip_id=trip.id, type="accommodation", starts_at=datetime(2026, 3, 28, 14, 0, tzinfo=UTC)
    )
    db_session.add_all([flight, hotel_booking])
    await db_session.flush()
    db_session.add(BookingTraveller(booking_id=flight.id, trip_id=trip.id, user_id=user.id))
    db_session.add(JournalEntry(day_id=plain.id, author_user_id=user.id, text="JOURNAL-SENTINEL"))
    db_session.add(
        PrivateNote(trip_id=trip.id, author_user_id=user.id, text="PRIVATE-NOTE-SENTINEL")
    )
    await db_session.flush()

    content = await load_sync_content(db_session, trip.id, user.id)
    assert content is not None
    events = build_events(content)

    by_id = {e.rumbo_id: e for e in events}
    assert len(events) == len(by_id) == 6
    assert set(by_id) == {
        f"day:{titled.id}",
        f"day:{plain.id}",
        f"stop:{timed.id}",
        f"booking:{flight.id}",
        f"lodging_in:{lodging.id}",
        f"lodging_out:{lodging.id}",
    }  # no event for the untimed stop or the accommodation booking

    assert by_id[f"day:{titled.id}"].event.title == "Arrival"
    assert by_id[f"day:{titled.id}"].event.start == date(2026, 3, 28)
    assert by_id[f"day:{titled.id}"].event.end == date(2026, 3, 29)
    assert by_id[f"day:{plain.id}"].event.title == "Day 2"
    stop = by_id[f"stop:{timed.id}"]
    assert stop.event.start == datetime(2026, 3, 29, 10, 0, tzinfo=BERLIN)
    assert _dt(stop.event.start).utcoffset() == timedelta(hours=2)
    assert stop.event.end == datetime(2026, 3, 29, 11, 30, tzinfo=BERLIN)
    assert (stop.subject_kind, stop.subject_id, stop.version) == ("stop", timed.id, 1)
    fl = by_id[f"booking:{flight.id}"].event
    assert fl.title == "LH714 · Lisbon Airport → Hotel Berlin"
    assert (fl.tz, fl.end_tz) == ("Europe/Lisbon", "Europe/Berlin")
    assert fl.start == datetime(2026, 3, 28, 6, 0, tzinfo=UTC)
    assert fl.end == datetime(2026, 3, 28, 9, 30, tzinfo=UTC)
    assert _dt(fl.start).hour == 6 and _dt(fl.end).hour == 10
    lin = by_id[f"lodging_in:{lodging.id}"].event
    lout = by_id[f"lodging_out:{lodging.id}"].event
    assert (lin.start, lin.end) == (date(2026, 3, 28), date(2026, 3, 29))
    assert (lout.start, lout.end) == (date(2026, 3, 30), date(2026, 3, 31))
    assert lin.title == "Check-in: Hotel Berlin"
    assert lin.location == "Hotel Berlin, Unter den Linden 1"

    blob = repr([(e.event, e.rumbo_id) for e in events])
    for sentinel in SENTINELS:
        assert sentinel not in blob, sentinel
    for value in ("98765431", "1234567", "example.com"):
        assert value not in blob


def _day(position: int = 0, **kw: object) -> SyncDay:
    values: dict[str, object] = {
        "id": uuid.uuid4(),
        "position": position,
        "title": None,
        "first_stop_zone": None,
        "version": 3,
    }
    return SyncDay(**(values | kw))  # type: ignore[arg-type]


def _stop(day: SyncDay, **kw: object) -> SyncStop:
    values: dict[str, object] = {
        "id": uuid.uuid4(),
        "day_id": day.id,
        "position": 0,
        "place_name": "Spot",
        "place_address": None,
        "place_zone": "Europe/Berlin",
        "planned_arrival": time(10, 0),
        "planned_departure": None,
        "duration_minutes": None,
        "version": 4,
    }
    return SyncStop(**(values | kw))  # type: ignore[arg-type]


def _booking(**kw: object) -> SyncBooking:
    values: dict[str, object] = {
        "id": uuid.uuid4(),
        "type": "train",
        "provider": None,
        "starts_at": datetime(2026, 7, 10, 8, 0, tzinfo=UTC),
        "ends_at": datetime(2026, 7, 10, 10, 0, tzinfo=UTC),
        "start_place_name": None,
        "start_zone": None,
        "end_zone": None,
        "booking_zone": None,
        "version": 1,
    }
    return SyncBooking(**(values | kw))  # type: ignore[arg-type]


def _content(start: date | None = date(2026, 7, 10), **kw: object) -> SyncContent:
    return SyncContent(start_date=start, **kw)  # type: ignore[arg-type]


def _one(events: list[DesiredEvent], kind: str) -> DesiredEvent:
    found = [e for e in events if e.subject_kind == kind]
    assert len(found) == 1
    return found[0]


def test_no_start_date_gives_no_events() -> None:
    day = _day()
    assert build_events(_content(None, days=[day], stops=[_stop(day)])) == []


def test_stop_on_dst_change_day_uses_the_offset_valid_at_that_time() -> None:
    # Europe/Berlin springs forward on 2026-03-29 at 02:00 -> 03:00.
    day = _day()
    after = _stop(day, planned_arrival=time(10, 0), duration_minutes=60)
    in_gap = _stop(day, position=1, planned_arrival=time(2, 30))  # does not exist locally
    events = build_events(_content(date(2026, 3, 29), days=[day], stops=[after, in_gap]))
    a = _one([e for e in events if e.rumbo_id == f"stop:{after.id}"], "stop").event
    assert _dt(a.start).astimezone(UTC) == datetime(2026, 3, 29, 8, 0, tzinfo=UTC)
    assert _dt(a.end).astimezone(UTC) == datetime(2026, 3, 29, 9, 0, tzinfo=UTC)
    g = next(e for e in events if e.rumbo_id == f"stop:{in_gap.id}").event
    # The gap time keeps the pre-change offset (+01:00), so it lands at 03:30 CEST.
    assert _dt(g.start).astimezone(UTC) == datetime(2026, 3, 29, 1, 30, tzinfo=UTC)
    assert _dt(g.start).hour == 3 and _dt(g.start).utcoffset() == timedelta(hours=2)
    assert g.tz == "Europe/Berlin"


def test_duration_beats_departure_and_default_is_one_hour() -> None:
    day = _day()
    both = _stop(day, duration_minutes=45, planned_departure=time(13, 0))
    leave = _stop(day, planned_arrival=time(11, 0), planned_departure=time(12, 15))
    # a departure before the arrival ends the next day: 22:00-01:00 is 3 hours
    bad_leave = _stop(day, planned_arrival=time(22, 0), planned_departure=time(1, 0))
    plain = _stop(day, planned_arrival=time(14, 0))
    events = {
        e.subject_id: e.event
        for e in build_events(_content(days=[day], stops=[both, leave, bad_leave, plain]))
        if e.subject_kind == "stop"
    }

    def length(s: SyncStop) -> int:
        e = events[s.id]
        return int((_dt(e.end) - _dt(e.start)).total_seconds() // 60)

    assert [length(s) for s in (both, leave, bad_leave, plain)] == [45, 75, 180, 60]


def test_stop_without_place_zone_falls_back_to_day_zone_then_utc() -> None:
    zoned = _day(0, first_stop_zone="Asia/Tokyo")
    bare = _day(1)
    s1 = _stop(zoned, place_zone=None)
    s2 = _stop(bare, place_zone="Not/AZone")
    by_id = {
        e.subject_id: e.event for e in build_events(_content(days=[zoned, bare], stops=[s1, s2]))
    }
    assert by_id[s1.id].tz == "Asia/Tokyo"
    assert _dt(by_id[s1.id].start).astimezone(UTC).hour == 1
    assert by_id[s2.id].tz == "UTC"
    assert by_id[s2.id].start == datetime(2026, 7, 11, 10, 0, tzinfo=UTC)


def test_booking_without_zone_uses_booking_zone_then_day_zone_then_utc() -> None:
    day = _day(0, first_stop_zone="Europe/Lisbon")
    own = _booking(booking_zone="Asia/Tokyo")
    from_day = _booking(provider="DB")
    off_trip = _booking(starts_at=datetime(2026, 8, 1, 8, 0, tzinfo=UTC))
    built = build_events(_content(days=[day], bookings=[own, from_day, off_trip]))
    events = {e.subject_id: e.event for e in built}
    assert (events[own.id].tz, events[own.id].end_tz) == ("Asia/Tokyo", None)
    assert events[from_day.id].tz == "Europe/Lisbon"
    assert events[from_day.id].title == "Train: DB"
    assert events[off_trip.id].tz == "UTC"


def test_transport_title_has_number_and_route_with_fallbacks() -> None:
    full = _booking(
        type="flight", number="LH714", start_place_name="Berlin", end_place_name="Tokyo"
    )
    no_number = _booking(type="train", start_place_name="Lisboa", end_place_name="Porto")
    one_place = _booking(type="bus", provider="FlixBus", start_place_name="Lisboa")
    bare = _booking(type="ferry")
    built = build_events(_content(bookings=[full, no_number, one_place, bare]))
    titles = {e.subject_id: e.event.title for e in built}
    assert titles[full.id] == "LH714 · Berlin → Tokyo"
    assert titles[no_number.id] == "Lisboa → Porto"
    assert titles[one_place.id] == "Bus: FlixBus"
    assert titles[bare.id] == "Ferry"


def test_booking_without_valid_end_lasts_one_hour_and_non_transport_is_skipped() -> None:
    no_end = _booking(ends_at=None)
    backwards = _booking(ends_at=datetime(2026, 7, 10, 7, 0, tzinfo=UTC))
    hotel = _booking(type="accommodation")
    events = build_events(_content(bookings=[no_end, backwards, hotel]))
    assert {e.subject_id for e in events} == {no_end.id, backwards.id}
    for e in events:
        assert _dt(e.event.end) - _dt(e.event.start) == timedelta(hours=1)


def _lodging(day_ids: list[uuid.UUID], **kw: object) -> SyncLodging:
    values: dict[str, object] = {
        "id": uuid.uuid4(),
        "place_name": "Hotel",
        "place_address": None,
        "place_zone": "Europe/Berlin",
        "day_ids": day_ids,
        "booking_starts_at": None,
        "booking_ends_at": None,
        "version": 2,
    }
    return SyncLodging(**(values | kw))  # type: ignore[arg-type]


def test_lodging_uses_booking_times_on_its_dates_else_all_day() -> None:
    d0, d1 = _day(0), _day(1)
    matching = _lodging(
        [d0.id, d1.id],
        booking_starts_at=datetime(2026, 7, 10, 13, 0, tzinfo=UTC),  # 15:00 Berlin, same date
        booking_ends_at=datetime(2026, 7, 20, 9, 0, tzinfo=UTC),  # not the check-out date
    )
    events = build_events(_content(days=[d0, d1], lodgings=[matching]))
    lin = _one(events, "lodging_in").event
    lout = _one(events, "lodging_out").event
    assert lin.start == datetime(2026, 7, 10, 15, 0, tzinfo=BERLIN) and not lin.all_day
    assert lin.end == datetime(2026, 7, 10, 16, 0, tzinfo=BERLIN)
    assert lout.all_day and lout.start == date(2026, 7, 12)


def test_lodging_without_live_days_has_no_events() -> None:
    events = build_events(_content(days=[_day()], lodgings=[_lodging([uuid.uuid4()])]))
    assert [e.subject_kind for e in events] == ["day"]


def test_content_hash_is_stable_and_changes_with_stop_time_day_title_and_booking_time() -> None:
    day = _day()
    stop = _stop(day)
    booking = _booking()

    def hashes(
        day_title: str | None = None,
        stop_kw: dict[str, object] | None = None,
        booking_kw: dict[str, object] | None = None,
    ) -> dict[str, str]:
        d = _day(0, id=day.id, title=day_title)
        s = _stop(d, id=stop.id, **(stop_kw or {}))
        b = _booking(id=booking.id, **(booking_kw or {}))
        built = build_events(_content(days=[d], stops=[s], bookings=[b]))
        return {e.rumbo_id: e.content_hash for e in built}

    base = hashes()
    assert hashes() == base
    assert hashes(stop_kw={"version": 9}) == base  # the version is not part of the content
    changed_stop = hashes(stop_kw={"planned_arrival": time(10, 30)})
    assert changed_stop[f"stop:{stop.id}"] != base[f"stop:{stop.id}"]
    assert changed_stop[f"day:{day.id}"] == base[f"day:{day.id}"]
    assert hashes(day_title="Hike")[f"day:{day.id}"] != base[f"day:{day.id}"]
    moved = hashes(booking_kw={"starts_at": datetime(2026, 7, 10, 8, 5, tzinfo=UTC)})
    assert moved[f"booking:{booking.id}"] != base[f"booking:{booking.id}"]


@pytest.mark.parametrize(
    ("locale", "day", "check_in", "check_out"),
    [
        ("en", "Day 1", "Check-in: Hotel", "Check-out: Hotel"),
        ("de", "Tag 1", "Check-in: Hotel", "Check-out: Hotel"),
        ("es", "Día 1", "Entrada: Hotel", "Salida: Hotel"),
        ("fr", "Jour 1", "Arrivée : Hotel", "Départ : Hotel"),
    ],
)
def test_titles_are_localized(locale: str, day: str, check_in: str, check_out: str) -> None:
    d = _day()
    events = build_events(_content(locale=locale, days=[d], lodgings=[_lodging([d.id])]))
    assert _one(events, "day").event.title == day
    assert _one(events, "lodging_in").event.title == check_in
    assert _one(events, "lodging_out").event.title == check_out


def test_unknown_locale_falls_back_to_english() -> None:
    assert _one(build_events(_content(locale="xx", days=[_day()])), "day").event.title == "Day 1"


async def _day_with_stops(
    db: AsyncSession, zones: list[str], arrivals: list[time | None]
) -> tuple[Trip, User, list[Stop]]:
    user = User(email="zone@example.com", display_name="Zone")
    trip = Trip(title="Zones", travel_style="city_trip", start_date=date(2026, 7, 10))
    db.add_all([user, trip])
    places = [_place(f"P{i}", z) for i, z in enumerate(zones)]
    db.add_all(places)
    await db.flush()
    day = Day(trip_id=trip.id, position=0)
    db.add(day)
    await db.flush()
    stops = [
        Stop(day_id=day.id, position=i, place_id=p.id, planned_arrival=a)
        for i, (p, a) in enumerate(zip(places, arrivals, strict=True))
    ]
    db.add_all(stops)
    await db.flush()
    return trip, user, stops


async def test_untimed_first_stop_sets_the_day_zone(db_session: AsyncSession) -> None:
    trip, user, stops = await _day_with_stops(
        db_session, ["Asia/Tokyo", "Not/AZone"], [None, time(9, 0)]
    )
    content = await load_sync_content(db_session, trip.id, user.id)
    assert content is not None
    events = {e.subject_kind: e.event for e in build_events(content)}
    assert set(events) == {"day", "stop"}  # the untimed first stop has no event of its own
    assert events["stop"].tz == "Asia/Tokyo"
    assert _dt(events["stop"].start).astimezone(UTC).hour == 0


async def test_invalid_first_stop_zone_gives_utc_like_the_shared_resolver(
    db_session: AsyncSession,
) -> None:
    # bookings/transport_days.py takes the first stop's zone even when it is invalid (then UTC);
    # a later valid zone does not replace it.
    trip, user, _ = await _day_with_stops(
        db_session, ["Not/AZone", "Asia/Tokyo", "Not/AZone"], [None, None, time(9, 0)]
    )
    content = await load_sync_content(db_session, trip.id, user.id)
    assert content is not None
    stop = next(e for e in build_events(content) if e.subject_kind == "stop").event
    assert stop.tz == "UTC"
