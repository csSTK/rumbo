import uuid
from datetime import UTC, date, datetime

from sqlalchemy import update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.bookings.models import Booking, BookingTraveller
from rumbo.calendar_feeds.content import load_calendar_content
from rumbo.calendar_feeds.ics import build_ics
from rumbo.journal.models import JournalEntry
from rumbo.notes.models import PrivateNote
from rumbo.trips.models import Day, Lodging, Place, Stay, Stop, Trip, TripMember
from tests.helpers.db import _place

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


async def _setup(db: AsyncSession):  # type: ignore[no-untyped-def]
    user = User(
        email="traveller-sentinel@example.com", display_name="TRAVELLER-SENTINEL", locale="de"
    )
    trip = Trip(
        title="Portugal",
        travel_style="road_trip",
        start_date=date(2026, 7, 10),
        daily_budget_minor=1234567,
        daily_budget_currency="EUR",
    )
    db.add_all([user, trip])
    await db.flush()
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role="owner"))
    return user, trip


async def test_selects_trip_content_and_leaks_no_sensitive_value(db_session: AsyncSession) -> None:
    user, trip = await _setup(db_session)
    lisbon = await _place(db_session, "Lisbon")
    tokyo = Place(name="Tokyo", location=(139.7, 35.7), country_code="JP", timezone="Asia/Tokyo")
    db_session.add(tokyo)
    await db_session.flush()
    stay = Stay(
        trip_id=trip.id, place_id=lisbon.id, position=0, nights=2, notes="STAY-NOTE-SENTINEL"
    )
    db_session.add(stay)
    await db_session.flush()
    lodging = Lodging(trip_id=trip.id, place_id=lisbon.id, notes="LODGING-NOTE-SENTINEL")
    db_session.add(lodging)
    await db_session.flush()
    day = Day(
        trip_id=trip.id,
        position=0,
        notes="DAY-NOTE-SENTINEL",
        stay_id=stay.id,
        lodging_id=lodging.id,
    )
    db_session.add(day)
    await db_session.flush()
    stop = Stop(day_id=day.id, position=0, place_id=lisbon.id, notes="STOP-NOTE-SENTINEL")
    db_session.add(stop)
    booking = Booking(
        trip_id=trip.id,
        type="flight",
        provider="TAP",
        confirmation_code="CONF-SENTINEL-7Q",
        starts_at=datetime(2026, 7, 10, 8, 0, tzinfo=UTC),
        ends_at=datetime(2026, 7, 10, 20, 0, tzinfo=UTC),
        start_place_id=lisbon.id,
        end_place_id=tokyo.id,
        price_minor=98765431,
        currency="EUR",
        details={
            "seat": "PRICE-SENTINEL",
            "flight_number": "TP 1234",
            "address": "Rua Augusta 1",
            "note": "BOOKING-NOTE-SENTINEL",
        },
        attachment_key="ATTACHMENT-SENTINEL/key.bin",
    )
    db_session.add(booking)
    await db_session.flush()
    db_session.add(BookingTraveller(booking_id=booking.id, trip_id=trip.id, user_id=user.id))
    db_session.add(JournalEntry(day_id=day.id, author_user_id=user.id, text="JOURNAL-SENTINEL"))
    db_session.add(
        PrivateNote(trip_id=trip.id, author_user_id=user.id, text="PRIVATE-NOTE-SENTINEL")
    )
    await db_session.flush()

    content = await load_calendar_content(db_session, trip.id, user.id)
    assert content is not None
    ics = build_ics(content)

    for sentinel in SENTINELS:
        assert sentinel not in ics, sentinel
    assert "98765431" not in ics and "1234567" not in ics
    assert "example.com" not in ics
    # What is allowed does show.
    assert content.locale == "de"
    assert "SUMMARY:Tag 1: Lisbon" in ics
    assert "DESCRIPTION:Lisbon" in ics
    assert "SUMMARY:Unterkunft: Lisbon" in ics
    assert "SUMMARY:TP 1234 · Lisbon → Tokyo" in ics
    assert "LOCATION:Rua Augusta 1" in ics or "LOCATION:Lisbon" in ics
    assert "DTSTART;TZID=Europe/Lisbon:20260710T090000" in ics
    assert "DTEND;TZID=Asia/Tokyo:20260710T050000" not in ics
    assert "DTEND;TZID=Asia/Tokyo:20260711T050000" in ics


async def test_skips_deleted_rows_and_bookings_without_start(db_session: AsyncSession) -> None:
    user, trip = await _setup(db_session)
    day = Day(trip_id=trip.id, position=0)
    gone = Day(trip_id=trip.id, position=1, deleted_at=datetime(2026, 1, 1, tzinfo=UTC))
    undated = Booking(trip_id=trip.id, type="bus", provider="UNDATED")
    deleted = Booking(
        trip_id=trip.id,
        type="bus",
        provider="DELETED",
        starts_at=datetime(2026, 7, 10, tzinfo=UTC),
        deleted_at=datetime(2026, 1, 1, tzinfo=UTC),
    )
    db_session.add_all([day, gone, undated, deleted])
    await db_session.flush()

    content = await load_calendar_content(db_session, trip.id, user.id)
    assert content is not None
    assert [d.id for d in content.days] == [day.id]
    assert content.bookings == []


async def test_booking_uses_booking_timezone_when_place_has_none_and_address_as_location(
    db_session: AsyncSession,
) -> None:
    _, trip = await _setup(db_session)
    db_session.add(
        Booking(
            trip_id=trip.id,
            type="accommodation",
            starts_at=datetime(2026, 7, 10, 14, 0, tzinfo=UTC),
            timezone="Europe/Lisbon",
            details={"address": "Rua Augusta 1"},
        )
    )
    await db_session.flush()
    content = await load_calendar_content(db_session, trip.id)
    assert content is not None
    assert content.bookings[0].start_zone == "Europe/Lisbon"
    assert content.bookings[0].location == "Rua Augusta 1"
    assert content.locale == "en"


async def test_origin_name_and_unknown_user_locale(db_session: AsyncSession) -> None:
    _, trip = await _setup(db_session)
    home = await _place(db_session, "Berlin Home")
    await db_session.execute(update(Trip).where(Trip.id == trip.id).values(origin_place_id=home.id))
    content = await load_calendar_content(db_session, trip.id, uuid.uuid4())
    assert content is not None
    assert content.trip.origin_name == "Berlin Home"
    assert content.locale == "en"


async def test_returns_none_for_missing_or_deleted_trip(db_session: AsyncSession) -> None:
    _, trip = await _setup(db_session)
    assert await load_calendar_content(db_session, uuid.uuid4()) is None
    await db_session.execute(
        update(Trip).where(Trip.id == trip.id).values(deleted_at=datetime(2026, 1, 1, tzinfo=UTC))
    )
    assert await load_calendar_content(db_session, trip.id) is None


async def test_hides_names_of_soft_deleted_places(db_session: AsyncSession) -> None:
    user, trip = await _setup(db_session)
    kept = await _place(db_session, "Kept Place")
    gone = await _place(db_session, "Ghost Place")
    await db_session.execute(
        update(Place).where(Place.id == gone.id).values(deleted_at=datetime(2026, 1, 1, tzinfo=UTC))
    )
    stay = Stay(trip_id=trip.id, place_id=gone.id, position=0, nights=1)
    db_session.add(stay)
    await db_session.flush()
    lodging = Lodging(trip_id=trip.id, place_id=gone.id)
    db_session.add(lodging)
    await db_session.flush()
    day = Day(trip_id=trip.id, position=0, stay_id=stay.id, lodging_id=lodging.id)
    db_session.add(day)
    await db_session.flush()
    db_session.add_all(
        [
            Stop(day_id=day.id, position=0, place_id=gone.id),
            Stop(day_id=day.id, position=1, place_id=kept.id),
        ]
    )
    await db_session.flush()

    content = await load_calendar_content(db_session, trip.id, user.id)
    assert content is not None
    ics = build_ics(content)
    assert "Ghost Place" not in ics
    assert "Kept Place" in ics


async def test_lodging_carries_the_place_address_into_the_feed(db_session: AsyncSession) -> None:
    user, trip = await _setup(db_session)
    hotel = await _place(db_session, "Hotel Sol")
    await db_session.execute(
        update(Place).where(Place.id == hotel.id).values(address="Calle Mayor 1, Madrid")
    )
    lodging = Lodging(trip_id=trip.id, place_id=hotel.id)
    db_session.add(lodging)
    await db_session.flush()
    db_session.add(Day(trip_id=trip.id, position=0, lodging_id=lodging.id))
    await db_session.flush()

    content = await load_calendar_content(db_session, trip.id, user.id)
    assert content is not None
    assert [(x.place_name, x.place_address) for x in content.lodgings] == [
        ("Hotel Sol", "Calle Mayor 1, Madrid")
    ]
    assert "LOCATION:Calle Mayor 1\\, Madrid" in build_ics(content)


async def test_day_updated_at_does_not_decrease_when_a_stop_is_deleted(
    db_session: AsyncSession,
) -> None:
    user, trip = await _setup(db_session)
    lisbon = await _place(db_session, "Lisbon")
    day = Day(trip_id=trip.id, position=0, updated_at=datetime(2026, 1, 1, tzinfo=UTC))
    db_session.add(day)
    await db_session.flush()
    kept = Stop(
        day_id=day.id,
        position=0,
        place_id=lisbon.id,
        updated_at=datetime(2026, 2, 1, tzinfo=UTC),
    )
    other = Stop(
        day_id=day.id,
        position=1,
        place_id=lisbon.id,
        updated_at=datetime(2026, 3, 1, tzinfo=UTC),
    )
    db_session.add_all([kept, other])
    await db_session.flush()
    before = await load_calendar_content(db_session, trip.id, user.id)
    assert before is not None

    await db_session.execute(
        update(Stop)
        .where(Stop.id == other.id)
        .values(
            deleted_at=datetime(2026, 4, 1, tzinfo=UTC), updated_at=datetime(2026, 3, 1, tzinfo=UTC)
        )
    )
    after = await load_calendar_content(db_session, trip.id, user.id)
    assert after is not None
    assert after.days[0].updated_at >= before.days[0].updated_at
    assert after.days[0].updated_at == datetime(2026, 4, 1, tzinfo=UTC)
    assert after.days[0].stop_names == ["Lisbon"]
