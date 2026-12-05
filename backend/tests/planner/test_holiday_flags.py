"""check_trip marks a day as a holiday from the stored rows (no source is ever called)."""

from datetime import date, time

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.holidays.models import PublicHoliday as HolidayRow
from rumbo.planner import service
from rumbo.trips.models import Day, Place, Stop, Trip

PH_RULE = "Mo-Su 09:00-18:00; PH off"


def _place(name: str, country: str) -> Place:
    return Place(
        name=name,
        location=(1.0, 2.0),
        country_code=country,
        timezone="UTC",
        opening_hours=PH_RULE,
    )


async def _seed(db: AsyncSession, country: str, holiday_country: str | None) -> Trip:
    trip = Trip(
        title="T",
        travel_style="road_trip",
        start_date=date(2026, 11, 9),
        end_date=date(2026, 11, 10),
    )
    db.add(trip)
    place = _place("Shop", country)
    db.add(place)
    await db.flush()
    for pos in (0, 1):
        day = Day(trip_id=trip.id, position=pos)
        db.add(day)
        await db.flush()
        db.add(Stop(day_id=day.id, position=0, place_id=place.id, planned_arrival=time(11)))
    if holiday_country:
        db.add(
            HolidayRow(
                country=holiday_country,
                year=2026,
                date=date(2026, 11, 9),
                local_name="Feiertag",
                name="Holiday",
            )
        )
    await db.flush()
    return trip


async def test_stored_holiday_of_the_days_country_closes_the_stop(db_session: AsyncSession) -> None:
    trip = await _seed(db_session, "DE", "DE")
    issues = await service.check_trip(db_session, trip)
    closed = [i for i in issues if i.code == "closed"]
    # only the first day (2026-11-09) is a holiday
    assert [i.params["date"] for i in closed] == ["2026-11-09"]


async def test_holiday_of_another_country_does_not_close(db_session: AsyncSession) -> None:
    trip = await _seed(db_session, "DE", "FR")
    assert [i for i in await service.check_trip(db_session, trip) if i.code == "closed"] == []


async def test_no_stored_holidays_means_no_closed_issue(db_session: AsyncSession) -> None:
    trip = await _seed(db_session, "DE", None)
    assert [i for i in await service.check_trip(db_session, trip) if i.code == "closed"] == []


async def test_day_without_country_uses_the_destination_country(db_session: AsyncSession) -> None:
    dest = _place("Berlin", "DE")
    db_session.add(dest)
    await db_session.flush()
    trip = Trip(
        title="T",
        travel_style="city_trip",
        start_date=date(2026, 11, 9),
        end_date=date(2026, 11, 9),
        destination_place_id=dest.id,
    )
    db_session.add(trip)
    await db_session.flush()
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    db_session.add(
        HolidayRow(
            country="DE", year=2026, date=date(2026, 11, 9), local_name="Feiertag", name="Holiday"
        )
    )
    await db_session.flush()
    assert await service.holiday_flags(db_session, trip, [day]) == {day.id: "Feiertag"}
