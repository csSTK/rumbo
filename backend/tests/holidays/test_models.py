import uuid
from datetime import UTC, date, datetime

import pytest
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.holidays.models import HolidayFetch, PublicHoliday

FETCHED_AT = datetime(2026, 12, 4, 9, 0, tzinfo=UTC)


async def test_fetch_row_roundtrips(db_session: AsyncSession) -> None:
    fetch = HolidayFetch(country="DE", year=2027, fetched_at=FETCHED_AT)
    db_session.add(fetch)
    await db_session.flush()
    await db_session.refresh(fetch)
    assert isinstance(fetch.id, uuid.UUID)
    assert fetch.country == "DE"
    assert fetch.year == 2027
    assert fetch.fetched_at == FETCHED_AT


async def test_holiday_row_roundtrips(db_session: AsyncSession) -> None:
    holiday = PublicHoliday(
        country="FR",
        year=2027,
        date=date(2027, 7, 14),
        local_name="Fête nationale",
        name="Bastille Day",
    )
    db_session.add(holiday)
    await db_session.flush()
    await db_session.refresh(holiday)
    assert isinstance(holiday.id, uuid.UUID)
    assert holiday.country == "FR"
    assert holiday.date == date(2027, 7, 14)
    assert holiday.local_name == "Fête nationale"
    assert holiday.name == "Bastille Day"


async def test_second_fetch_for_same_country_and_year_violates_unique(
    db_session: AsyncSession,
) -> None:
    db_session.add(HolidayFetch(country="DE", year=2027, fetched_at=FETCHED_AT))
    await db_session.flush()
    db_session.add(HolidayFetch(country="DE", year=2027, fetched_at=FETCHED_AT))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_fetch_for_another_year_or_country_is_allowed(db_session: AsyncSession) -> None:
    db_session.add(HolidayFetch(country="DE", year=2027, fetched_at=FETCHED_AT))
    await db_session.flush()
    db_session.add(HolidayFetch(country="DE", year=2028, fetched_at=FETCHED_AT))
    db_session.add(HolidayFetch(country="CH", year=2027, fetched_at=FETCHED_AT))
    await db_session.flush()


async def test_same_date_and_local_name_twice_violates_unique(db_session: AsyncSession) -> None:
    day = date(2027, 12, 25)
    db_session.add(
        PublicHoliday(country="DE", year=2027, date=day, local_name="Weihnachten", name="Christmas")
    )
    await db_session.flush()
    db_session.add(
        PublicHoliday(
            country="DE", year=2027, date=day, local_name="Weihnachten", name="Christmas Day"
        )
    )
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_two_holidays_on_one_date_with_different_local_names_are_allowed(
    db_session: AsyncSession,
) -> None:
    day = date(2027, 12, 25)
    db_session.add(
        PublicHoliday(country="CH", year=2027, date=day, local_name="Weihnachten", name="Christmas")
    )
    db_session.add(
        PublicHoliday(
            country="CH", year=2027, date=day, local_name="Stephanstag", name="St. Stephen's Day"
        )
    )
    await db_session.flush()
