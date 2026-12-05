"""Public holidays: which country each trip day is in, the DB cache and its refresh.

Holidays are fetched per country and year through a `HolidaySource` and cached in
`public_holidays` (one `holiday_fetches` row per country and year). Readers use `stored_holidays`
and never call the provider; only `ensure_holidays` and the worker's `refresh_holidays` fetch.
"""

import datetime as dt
import logging
import unicodedata
import uuid
from collections import defaultdict
from collections.abc import Iterable

from sqlalchemy import delete, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.holidays.models import HolidayFetch
from rumbo.holidays.models import PublicHoliday as HolidayRow
from rumbo.holidays.schemas import DayHolidaysOut, HolidayNameOut, HolidayOut
from rumbo.integrations.country import UNKNOWN_COUNTRY, country_for_point
from rumbo.integrations.holidays import HolidayError, HolidaySource
from rumbo.trips.models import Day, Place, Stay, Stop, Trip

logger = logging.getLogger(__name__)

REFRESH_AFTER = dt.timedelta(days=30)
FAILURE_BACKOFF = dt.timedelta(hours=1)

# (country, year) -> when the last fetch failed; in-process, so a provider outage is not
# retried by every request (and does not drain the shared daily cap).
_failed_at: dict[tuple[str, int], dt.datetime] = {}


def _in_backoff(country: str, year: int, now: dt.datetime) -> bool:
    failed = _failed_at.get((country, year))
    return failed is not None and dt.timedelta(0) <= now - failed < FAILURE_BACKOFF


def day_date(trip: Trip, day: Day) -> dt.date | None:
    """The calendar date of a day (trip start plus position), None for an undated trip."""
    if trip.start_date is None:
        return None
    return trip.start_date + dt.timedelta(days=day.position)


def _place_country(place: Place | None) -> str | None:
    if place is None:
        return None
    code = (place.country_code or "").strip().upper()
    if len(code) == 2 and code != UNKNOWN_COUNTRY:
        return code
    lon, lat = place.location
    found = country_for_point(lon, lat)
    return found if found and found != UNKNOWN_COUNTRY else None


async def _live_days(session: AsyncSession, trip: Trip) -> list[Day]:
    return list(
        (
            await session.scalars(
                select(Day).where(Day.trip_id == trip.id, Day.deleted_at.is_(None))
            )
        ).all()
    )


async def day_countries(session: AsyncSession, trip: Trip) -> dict[uuid.UUID, str | None]:
    """Country of each non-deleted day: its stay's place, else its last stop's place, else None."""
    return await _countries_of_days(session, await _live_days(session, trip))


async def destination_country(session: AsyncSession, trip: Trip) -> str | None:
    """Country of the trip destination, the fallback for a day without its own country."""
    if trip.destination_place_id is None:
        return None
    return _place_country(await session.get(Place, trip.destination_place_id))


async def _countries_of_days(session: AsyncSession, days: list[Day]) -> dict[uuid.UUID, str | None]:
    """Country of each non-deleted day: its stay's place, else its last stop's place, else None."""
    if not days:
        return {}
    stay_ids = {d.stay_id for d in days if d.stay_id is not None}
    stay_places: dict[uuid.UUID, Place] = {}
    if stay_ids:
        rows = await session.execute(
            select(Stay.id, Place)
            .join(Place, Place.id == Stay.place_id)
            .where(Stay.id.in_(stay_ids), Stay.deleted_at.is_(None))
        )
        stay_places = {stay_id: place for stay_id, place in rows.all()}
    last_stop: dict[uuid.UUID, Place] = {}
    rows = await session.execute(
        select(Stop.day_id, Place)
        .join(Place, Place.id == Stop.place_id)
        .where(Stop.day_id.in_([d.id for d in days]), Stop.deleted_at.is_(None))
        .order_by(Stop.day_id, Stop.position)
    )
    for day_id, place in rows.all():
        last_stop[day_id] = place  # ordered by position: the last one wins
    out: dict[uuid.UUID, str | None] = {}
    for d in days:
        country = _place_country(stay_places.get(d.stay_id)) if d.stay_id else None
        out[d.id] = country or _place_country(last_stop.get(d.id))
    return out


async def stored_holidays(
    session: AsyncSession, countries: Iterable[str], start: dt.date, end: dt.date
) -> dict[tuple[str, dt.date], list[HolidayOut]]:
    """Cached holidays of the countries between start and end (inclusive); reads the DB only."""
    codes = {c.upper() for c in countries}
    if not codes:
        return {}
    rows = await session.scalars(
        select(HolidayRow)
        .where(HolidayRow.country.in_(codes), HolidayRow.date >= start, HolidayRow.date <= end)
        .order_by(HolidayRow.date, HolidayRow.local_name)
    )
    out: dict[tuple[str, dt.date], list[HolidayOut]] = defaultdict(list)
    for row in rows:
        out[(row.country, row.date)].append(HolidayOut.model_validate(row))
    return dict(out)


async def _fetch_and_store(
    session: AsyncSession, source: HolidaySource, country: str, year: int, now: dt.datetime
) -> bool:
    """Fetch one country-year and replace its cached rows. False (nothing written) on failure
    or while the pair is in its failure backoff (no provider call then)."""
    if _in_backoff(country, year, now):
        return False
    try:
        holidays = await source.fetch(country, year)
    except HolidayError, ValueError:
        logger.warning("holiday fetch failed for %s %s", country, year)
        for key in [k for k, t in _failed_at.items() if now - t >= FAILURE_BACKOFF]:
            del _failed_at[key]
        _failed_at[(country, year)] = now
        return False
    _failed_at.pop((country, year), None)
    await session.execute(
        insert(HolidayFetch)
        .values(country=country, year=year, fetched_at=now)
        .on_conflict_do_nothing(constraint="uq_holiday_fetches_country_year")
    )
    await session.execute(
        update(HolidayFetch)
        .where(HolidayFetch.country == country, HolidayFetch.year == year)
        .values(fetched_at=now)
    )
    await session.execute(
        delete(HolidayRow).where(HolidayRow.country == country, HolidayRow.year == year)
    )
    rows = [
        {
            "country": country,
            "year": year,
            "date": h.date,
            "local_name": h.local_name[:120],
            "name": h.name[:120],
        }
        for h in holidays
        if h.date.year == year
    ]
    if rows:
        await session.execute(
            insert(HolidayRow)
            .values(rows)
            .on_conflict_do_nothing(constraint="uq_public_holidays_country_date_local_name")
        )
    return True


def _valid(country: str | None, year: int) -> str | None:
    code = (country or "").strip().upper()
    if len(code) != 2 or code == UNKNOWN_COUNTRY or not 1 <= year <= 9999:
        return None
    return code


async def ensure_holidays(
    session: AsyncSession, source: HolidaySource, country: str, year: int, now: dt.datetime
) -> bool:
    """Fetch a country-year only when it was never fetched. True when a fetch was stored.

    An unsupported country is stored as fetched with zero holidays. A provider error or an
    exhausted cap keeps the old rows and writes no `fetched_at`."""
    code = _valid(country, year)
    if code is None:
        return False
    existing = await session.scalar(
        select(HolidayFetch.id).where(HolidayFetch.country == code, HolidayFetch.year == year)
    )
    if existing is not None:
        return False
    return await _fetch_and_store(session, source, code, year, now)


async def refresh_holidays(session: AsyncSession, source: HolidaySource, now: dt.datetime) -> int:
    """Fetch the missing and the stale (older than 30 days) country-years of current trips.

    Current trips end today or later or have no end date; the pairs come from the dated days, like
    `trip_holidays`. Returns the number of pairs fetched; a failing pair does
    not stop the others."""
    today = now.date()
    trips = (
        await session.scalars(
            select(Trip).where(
                Trip.deleted_at.is_(None),
                Trip.start_date.is_not(None),
                or_(Trip.end_date.is_(None), Trip.end_date >= today),
            )
        )
    ).all()
    pairs: set[tuple[str, int]] = set()
    for trip in trips:
        for _, date, country in await _dated_days(session, trip):
            valid = _valid(country, date.year)
            if valid:
                pairs.add((valid, date.year))
    fetched = 0
    stale_before = now - REFRESH_AFTER
    for country, year in sorted(pairs):
        last = await session.scalar(
            select(HolidayFetch.fetched_at).where(
                HolidayFetch.country == country, HolidayFetch.year == year
            )
        )
        if last is not None and last >= stale_before:
            continue
        if await _fetch_and_store(session, source, country, year, now):
            fetched += 1
    return fetched


async def _dated_days(session: AsyncSession, trip: Trip) -> list[tuple[Day, dt.date, str]]:
    """Live days with a calendar date and a country (shared by the reader and the refresh)."""
    days = await _live_days(session, trip)
    countries = await _countries_of_days(session, days)
    dated: list[tuple[Day, dt.date, str]] = []
    for day in days:
        date = day_date(trip, day)
        country = countries.get(day.id)
        if date is not None and country:
            dated.append((day, date, country))
    return dated


async def trip_holidays(
    session: AsyncSession, source: HolidaySource, trip: Trip, now: dt.datetime
) -> list[DayHolidaysOut]:
    """Holidays on a trip's days by each day's own country, ordered by date.

    Missing country-years are fetched first (the caller commits); a failed fetch leaves what is
    stored. Days without a date or country are omitted."""
    dated = await _dated_days(session, trip)
    if not dated:
        return []
    for country, year in sorted({(c, d.year) for _, d, c in dated}):
        await ensure_holidays(session, source, country, year, now)
    stored = await stored_holidays(
        session,
        {c for _, _, c in dated},
        min(d for _, d, _ in dated),
        max(d for _, d, _ in dated),
    )
    out = [
        DayHolidaysOut(
            day_id=day.id,
            date=date,
            country=country,
            holidays=[HolidayNameOut(local_name=h.local_name, name=h.name) for h in found],
        )
        for day, date, country in dated
        if (found := stored.get((country, date)))
    ]
    return sorted(out, key=lambda e: (e.date, str(e.day_id)))


MAX_PROMPT_DAYS = 366


def _prompt_text(text: str) -> str:
    """Third-party holiday text for an LLM data block: line separators and other control or
    format characters (U+2028, U+2029, ...) become spaces so they cannot break out of it."""
    return " ".join(
        "".join(" " if unicodedata.category(c) in ("Cc", "Cf", "Zl", "Zp") else c for c in text)
        .strip()
        .split()
    )


async def prompt_holidays(session: AsyncSession, trip: Trip) -> list[dict[str, str]]:
    """Stored holidays inside the trip dates as prompt data, ordered by date; DB only, no fetch.

    A date uses the country of its day; a date without a day uses the trip destination's
    country. Each entry has date, country, local_name and name. Empty for an undated trip."""
    if trip.start_date is None:
        return []
    end = max(trip.end_date or trip.start_date, trip.start_date)
    start = trip.start_date
    end = min(end, start + dt.timedelta(days=MAX_PROMPT_DAYS - 1))
    days = await _live_days(session, trip)
    countries = await _countries_of_days(session, days)
    by_date: dict[dt.date, str | None] = {}
    for day in days:
        date = day_date(trip, day)
        if date is not None and start <= date <= end:
            by_date[date] = countries.get(day.id)
    destination = await destination_country(session, trip)
    per_date: dict[dt.date, str] = {}
    for offset in range((end - start).days + 1):
        date = start + dt.timedelta(days=offset)
        country = (by_date.get(date) if date in by_date else None) or destination
        if country:
            per_date[date] = country
    if not per_date:
        return []
    stored = await stored_holidays(session, set(per_date.values()), start, end)
    out: list[dict[str, str]] = []
    for date, country in sorted(per_date.items()):
        for h in stored.get((country, date), []):
            out.append(
                {
                    "date": date.isoformat(),
                    "country": country,
                    "local_name": _prompt_text(h.local_name),
                    "name": _prompt_text(h.name),
                }
            )
    return out
