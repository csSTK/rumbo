from datetime import UTC, date, datetime, timedelta

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.holidays.models import HolidayFetch
from rumbo.holidays.models import PublicHoliday as HolidayRow
from rumbo.holidays.service import day_countries, ensure_holidays, stored_holidays
from rumbo.integrations.holidays import HolidayError, PublicHoliday
from rumbo.trips.models import Day, Place, Stay, Stop, Trip

NOW = datetime(2026, 12, 4, 9, tzinfo=UTC)


class FakeSource:
    def __init__(self, data: dict[tuple[str, int], list[PublicHoliday]] | None = None) -> None:
        self.data = data or {}
        self.calls: list[tuple[str, int]] = []
        self.fail = False

    async def fetch(self, country: str, year: int) -> list[PublicHoliday]:
        self.calls.append((country, year))
        if self.fail:
            raise HolidayError("down")
        return self.data.get((country, year), [])


def _place(name: str, country: str, lon: float = 1.0, lat: float = 2.0) -> Place:
    return Place(name=name, location=(lon, lat), country_code=country, timezone="UTC")


async def _trip(db: AsyncSession) -> Trip:
    trip = Trip(
        title="T",
        travel_style="road_trip",
        start_date=date(2027, 5, 1),
        end_date=date(2027, 5, 5),
    )
    db.add(trip)
    await db.flush()
    return trip


async def test_stay_place_wins_over_last_stop(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    pt, es = _place("Lisbon", "PT"), _place("Madrid", "ES")
    db_session.add_all([pt, es])
    await db_session.flush()
    stay = Stay(trip_id=trip.id, place_id=pt.id, position=0, nights=1)
    db_session.add(stay)
    await db_session.flush()
    day = Day(trip_id=trip.id, position=0, stay_id=stay.id)
    db_session.add(day)
    await db_session.flush()
    db_session.add(Stop(day_id=day.id, position=0, place_id=es.id))
    await db_session.flush()
    assert await day_countries(db_session, trip) == {day.id: "PT"}


async def test_day_without_stay_uses_last_stop(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    pt, es = _place("Lisbon", "PT"), _place("Madrid", "ES")
    db_session.add_all([pt, es])
    await db_session.flush()
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    db_session.add_all(
        [
            Stop(day_id=day.id, position=0, place_id=pt.id),
            Stop(day_id=day.id, position=1, place_id=es.id),
        ]
    )
    await db_session.flush()
    assert await day_countries(db_session, trip) == {day.id: "ES"}


async def test_two_country_trip_gives_each_day_its_country(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    pt, es = _place("Lisbon", "PT"), _place("Madrid", "ES")
    db_session.add_all([pt, es])
    await db_session.flush()
    d0, d1 = Day(trip_id=trip.id, position=0), Day(trip_id=trip.id, position=1)
    db_session.add_all([d0, d1])
    await db_session.flush()
    db_session.add_all(
        [
            Stop(day_id=d0.id, position=0, place_id=pt.id),
            Stop(day_id=d1.id, position=0, place_id=es.id),
        ]
    )
    await db_session.flush()
    assert await day_countries(db_session, trip) == {d0.id: "PT", d1.id: "ES"}


async def test_unknown_country_is_resolved_from_the_point(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    place = _place("Berlin", "ZZ", lon=13.4, lat=52.5)
    db_session.add(place)
    await db_session.flush()
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    db_session.add(Stop(day_id=day.id, position=0, place_id=place.id))
    await db_session.flush()
    assert await day_countries(db_session, trip) == {day.id: "DE"}


async def test_day_without_a_place_gives_none(db_session: AsyncSession) -> None:
    trip = await _trip(db_session)
    day = Day(trip_id=trip.id, position=0)
    db_session.add(day)
    await db_session.flush()
    assert await day_countries(db_session, trip) == {day.id: None}


async def test_ensure_fetches_once_and_stores_rows(db_session: AsyncSession) -> None:
    source = FakeSource(
        {("DE", 2027): [PublicHoliday(date(2027, 5, 1), "Tag der Arbeit", "Labour")]}
    )
    assert await ensure_holidays(db_session, source, "DE", 2027, NOW) is True
    assert await ensure_holidays(db_session, source, "DE", 2027, NOW) is False
    assert source.calls == [("DE", 2027)]
    found = await stored_holidays(db_session, ["DE", "FR"], date(2027, 5, 1), date(2027, 5, 2))
    assert [h.name for h in found[("DE", date(2027, 5, 1))]] == ["Labour"]
    assert len(found) == 1


async def test_unsupported_country_is_stored_empty_and_not_refetched(
    db_session: AsyncSession,
) -> None:
    source = FakeSource()
    await ensure_holidays(db_session, source, "XK", 2027, NOW)
    await ensure_holidays(db_session, source, "XK", 2027, NOW)
    assert source.calls == [("XK", 2027)]
    fetches = (await db_session.scalars(select(HolidayFetch))).all()
    assert [(f.country, f.year) for f in fetches] == [("XK", 2027)]
    assert (await db_session.scalars(select(HolidayRow))).all() == []


async def test_holiday_error_writes_nothing(db_session: AsyncSession) -> None:
    source = FakeSource()
    source.fail = True
    assert await ensure_holidays(db_session, source, "DE", 2027, NOW) is False
    assert (await db_session.scalars(select(HolidayFetch))).all() == []


async def test_holiday_error_keeps_old_rows_and_fetched_at(db_session: AsyncSession) -> None:

    old = datetime(2026, 1, 1, tzinfo=UTC)
    db_session.add(HolidayFetch(country="DE", year=2027, fetched_at=old))
    db_session.add(
        HolidayRow(country="DE", year=2027, date=date(2027, 5, 1), local_name="Alt", name="Old")
    )
    await db_session.flush()
    source = FakeSource()
    source.fail = True
    from rumbo.holidays.service import _fetch_and_store

    assert await _fetch_and_store(db_session, source, "DE", 2027, NOW) is False
    fetch = await db_session.scalar(select(HolidayFetch))
    assert fetch is not None and fetch.fetched_at == old
    rows = (await db_session.scalars(select(HolidayRow))).all()
    assert [r.name for r in rows] == ["Old"]


async def test_only_other_year_dates_record_the_fetch_and_store_nothing(
    db_session: AsyncSession,
) -> None:
    source = FakeSource({("DE", 2027): [PublicHoliday(date(2028, 1, 1), "Neujahr", "New Year")]})
    assert await ensure_holidays(db_session, source, "DE", 2027, NOW) is True
    assert (await db_session.scalars(select(HolidayFetch))).all() != []
    assert (await db_session.scalars(select(HolidayRow))).all() == []


async def test_failed_fetch_is_not_retried_within_backoff(db_session: AsyncSession) -> None:
    source = FakeSource()
    source.fail = True
    assert await ensure_holidays(db_session, source, "PT", 2027, NOW) is False
    assert (
        await ensure_holidays(db_session, source, "PT", 2027, NOW + timedelta(minutes=30)) is False
    )
    assert source.calls == [("PT", 2027)]


async def test_failed_fetch_is_retried_after_backoff(db_session: AsyncSession) -> None:
    source = FakeSource({("PT", 2027): []})
    source.fail = True
    await ensure_holidays(db_session, source, "PT", 2027, NOW)
    source.fail = False
    assert await ensure_holidays(db_session, source, "PT", 2027, NOW + timedelta(hours=1)) is True
    assert source.calls == [("PT", 2027), ("PT", 2027)]


async def test_lower_case_and_empty_codes_are_normalised_or_resolved(
    db_session: AsyncSession,
) -> None:
    trip = await _trip(db_session)
    lower = _place("Madrid", "es", lon=-3.7, lat=40.4)
    empty = _place("Berlin", "", lon=13.4, lat=52.5)
    db_session.add_all([lower, empty])
    await db_session.flush()
    d0, d1 = Day(trip_id=trip.id, position=0), Day(trip_id=trip.id, position=1)
    db_session.add_all([d0, d1])
    await db_session.flush()
    db_session.add_all(
        [
            Stop(day_id=d0.id, position=0, place_id=lower.id),
            Stop(day_id=d1.id, position=0, place_id=empty.id),
        ]
    )
    await db_session.flush()
    assert await day_countries(db_session, trip) == {d0.id: "ES", d1.id: "DE"}
