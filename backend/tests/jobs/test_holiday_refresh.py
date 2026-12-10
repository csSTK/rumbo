from datetime import UTC, date, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.holidays.models import HolidayFetch
from rumbo.holidays.models import PublicHoliday as HolidayRow
from rumbo.holidays.service import refresh_holidays
from rumbo.integrations.holidays import HolidayError, PublicHoliday
from rumbo.jobs.holiday_refresh import JOB
from rumbo.jobs.registry import JOBS
from rumbo.trips.models import Day, Place, Stop, Trip

NOW = datetime(2026, 12, 4, 9, tzinfo=UTC)


class FakeSource:
    def __init__(self, failing: set[str] | None = None) -> None:
        self.calls: list[tuple[str, int]] = []
        self.failing = failing or set()

    async def fetch(self, country: str, year: int) -> list[PublicHoliday]:
        self.calls.append((country, year))
        if country in self.failing:
            raise HolidayError("down")
        return [PublicHoliday(date(year, 1, 1), "Neujahr", "New Year")]


async def _trip(
    db: AsyncSession, start: date, end: date | None, countries: list[str] | None = None
) -> Trip:
    trip = Trip(title="T", travel_style="road_trip", start_date=start, end_date=end)
    db.add(trip)
    await db.flush()
    for i, country in enumerate(countries or ["DE"]):
        place = Place(name=f"P{country}", location=(1.0, 2.0), country_code=country, timezone="UTC")
        db.add(place)
        await db.flush()
        day = Day(trip_id=trip.id, position=i)
        db.add(day)
        await db.flush()
        db.add(Stop(day_id=day.id, position=0, place_id=place.id))
    await db.flush()
    return trip


async def test_job_is_registered() -> None:
    assert JOB in JOBS
    assert JOB.interval_seconds == 6 * 60 * 60


async def test_fetch_29_days_old_is_not_refetched(db_session: AsyncSession) -> None:
    await _trip(db_session, date(2027, 1, 5), date(2027, 1, 9))
    db_session.add(HolidayFetch(country="DE", year=2027, fetched_at=NOW - timedelta(days=29)))
    await db_session.flush()
    source = FakeSource()
    assert await refresh_holidays(db_session, source, NOW) == 0
    assert source.calls == []


async def test_fetch_31_days_old_is_refetched(db_session: AsyncSession) -> None:
    await _trip(db_session, date(2027, 1, 5), date(2027, 1, 9))
    db_session.add(HolidayFetch(country="DE", year=2027, fetched_at=NOW - timedelta(days=31)))
    await db_session.flush()
    source = FakeSource()
    assert await refresh_holidays(db_session, source, NOW) == 1
    assert source.calls == [("DE", 2027)]


async def test_missing_pair_is_fetched(db_session: AsyncSession) -> None:
    await _trip(db_session, date(2027, 1, 5), date(2027, 1, 9))
    source = FakeSource()
    assert await refresh_holidays(db_session, source, NOW) == 1
    assert source.calls == [("DE", 2027)]


async def test_past_trip_is_skipped(db_session: AsyncSession) -> None:
    await _trip(db_session, date(2026, 11, 1), date(2026, 12, 3))
    source = FakeSource()
    assert await refresh_holidays(db_session, source, NOW) == 0
    assert source.calls == []


async def test_trip_spanning_new_year_fetches_both_years(db_session: AsyncSession) -> None:
    await _trip(db_session, date(2026, 12, 28), date(2027, 1, 3), ["DE"] * 7)
    source = FakeSource()
    await refresh_holidays(db_session, source, NOW)
    assert sorted(source.calls) == [("DE", 2026), ("DE", 2027)]


async def test_failing_pair_does_not_stop_the_others(db_session: AsyncSession) -> None:
    await _trip(db_session, date(2027, 1, 5), date(2027, 1, 9), ["DE", "FR"])
    source = FakeSource(failing={"DE"})
    assert await refresh_holidays(db_session, source, NOW) == 1
    assert sorted(source.calls) == [("DE", 2027), ("FR", 2027)]


async def test_trip_without_end_date_is_refreshed(db_session: AsyncSession) -> None:
    await _trip(db_session, date(2027, 1, 5), None)
    source = FakeSource()
    assert await refresh_holidays(db_session, source, NOW) == 1
    assert source.calls == [("DE", 2027)]


async def test_day_past_end_date_adds_its_year(db_session: AsyncSession) -> None:
    await _trip(db_session, date(2026, 12, 30), date(2026, 12, 31), ["DE"] * 4)
    source = FakeSource()
    await refresh_holidays(db_session, source, NOW)
    assert sorted(source.calls) == [("DE", 2026), ("DE", 2027)]


class ChangedSource:
    """Returns a different list than the one stored: one holiday dropped, one renamed."""

    async def fetch(self, country: str, year: int) -> list[PublicHoliday]:
        return [
            PublicHoliday(date(year, 1, 1), "Neujahr", "New Year"),
            PublicHoliday(date(year, 10, 3), "Tag der Deutschen Einheit (neu)", "German Unity Day"),
        ]


async def test_stale_refetch_replaces_the_stored_rows(db_session: AsyncSession) -> None:
    await _trip(db_session, date(2027, 1, 5), date(2027, 1, 9))
    fetched_at = NOW - timedelta(days=31)
    db_session.add(HolidayFetch(country="DE", year=2027, fetched_at=fetched_at))
    db_session.add_all(
        [
            HolidayRow(
                country="DE",
                year=2027,
                date=date(2027, 1, 1),
                local_name="Neujahr",
                name="New Year",
            ),
            HolidayRow(
                country="DE",
                year=2027,
                date=date(2027, 5, 1),
                local_name="Tag der Arbeit",
                name="Labour Day",
            ),
            HolidayRow(
                country="DE",
                year=2027,
                date=date(2027, 10, 3),
                local_name="Tag der Deutschen Einheit",
                name="German Unity Day",
            ),
        ]
    )
    await db_session.flush()

    assert await refresh_holidays(db_session, ChangedSource(), NOW) == 1

    stored = (
        await db_session.scalars(
            select(HolidayRow)
            .where(HolidayRow.country == "DE", HolidayRow.year == 2027)
            .order_by(HolidayRow.date)
        )
    ).all()
    assert [(r.date, r.local_name, r.name) for r in stored] == [
        (date(2027, 1, 1), "Neujahr", "New Year"),
        (date(2027, 10, 3), "Tag der Deutschen Einheit (neu)", "German Unity Day"),
    ]
    fetch = await db_session.scalar(
        select(HolidayFetch).where(HolidayFetch.country == "DE", HolidayFetch.year == 2027)
    )
    assert fetch is not None
    assert fetch.fetched_at == NOW
