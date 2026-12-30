"""Opening-hours fill: look up OSM `opening_hours` for places that have none and, in the worker
job, refresh stored ones that may have changed since.

Places with an `osm:<type>/<id>` external ref are looked up by id (up to 50 per Overpass call);
all others (geocoder and user-created places) by name within 50 m, and only a single candidate
whose normalised name equals the place name counts. Stored hours are replaced only by a found,
non-empty rule that differs: a missing object, no single name match, no `opening_hours` tag or a
provider failure keeps them. Places without hours are always looked up before places with hours.
The write is a conditional UPDATE that only applies while the row is unchanged since it was read,
and it bumps `version` and `updated_at` so every member device pulls the place; a row changed in
between is left alone and stays due.

Stamp policy: `opening_hours_checked_at` is set on every answered lookup, hit or miss, so a place
is asked again only after `RECHECK_AFTER` (a stamp alone does not bump `updated_at`). Nothing is
stamped when the run is cut short: an Overpass rate limit or daily cap stops the run (the
remaining places stay due); an invalid answer for an id batch stops it without stamps; an invalid
answer for one name lookup stamps that one place (it is the likely cause) and stops the run.
"""

import logging
import re
import unicodedata
import uuid
from collections.abc import Callable
from contextlib import AbstractAsyncContextManager
from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Protocol

from sqlalchemy import ColumnElement, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.daily_cap import DailyCap
from rumbo.integrations.pois import PoiError, PoiRateLimitedError
from rumbo.integrations.pois.overpass import MAX_HOURS_IDS, HoursCandidate
from rumbo.trips.models import Day, Place, Stop, Trip

logger = logging.getLogger(__name__)

RECHECK_AFTER = timedelta(days=30)
NEAR_RADIUS_M = 50
# Overpass calls one on-demand request may make: one id batch plus ten name lookups. Places
# left over stay due for the next request or the worker job.
REQUEST_MAX_CALLS = 11
_OSM_REF = re.compile(r"osm:((?:node|way|relation)/[1-9][0-9]{0,17})")
_SPACES = re.compile(r"\s+")


class HoursSource(Protocol):
    async def hours_by_ids(self, osm_ids: list[str]) -> dict[str, str | None]: ...

    async def hours_near(
        self, name: str, lon: float, lat: float, radius_m: int = 50
    ) -> list[HoursCandidate]: ...


@dataclass(frozen=True)
class FillResult:
    filled: int
    stopped: bool  # the run ended early (rate limit, daily cap or provider failure)


def normalise_name(name: str) -> str:
    """Casefolded, accent-stripped, whitespace-collapsed name for comparing OSM and our places."""
    decomposed = unicodedata.normalize("NFKD", name.casefold())
    stripped = "".join(c for c in decomposed if not unicodedata.combining(c))
    return _SPACES.sub(" ", stripped).strip()


def _osm_id(external_ref: str | None) -> str | None:
    match = _OSM_REF.fullmatch(external_ref or "")
    return match.group(1) if match else None


def _due(now: datetime) -> ColumnElement[bool]:
    return or_(
        Place.opening_hours_checked_at.is_(None),
        Place.opening_hours_checked_at < now - RECHECK_AFTER,
    )


# Places without hours first, then the least recently checked.
_DUE_ORDER = (
    Place.opening_hours.is_not(None),
    Place.opening_hours_checked_at.asc().nulls_first(),
    Place.id,
)


async def _store(
    session: AsyncSession,
    place_id: uuid.UUID,
    seen: tuple[int, str | None],
    hours: str | None,
    now: datetime,
) -> bool:
    """Stamp the place as checked and write `hours` if they differ from what was read (`seen` =
    version and hours then) and the row is still the same. True if written."""
    version, stored = seen
    if hours and hours != stored:
        result = await session.execute(
            update(Place)
            .where(
                Place.id == place_id,
                Place.version == version,
                Place.opening_hours.is_not_distinct_from(stored),
            )
            .values(
                opening_hours=hours,
                opening_hours_checked_at=now,
                version=Place.version + 1,
                # Not now(): the job's transaction may have started long before this write,
                # and a device's sync cursor must not already be past the new timestamp.
                updated_at=func.clock_timestamp(),
            )
        )
        return bool(result.rowcount)  # type: ignore[attr-defined]
    await session.execute(
        update(Place)
        .where(Place.id == place_id)
        .values(opening_hours_checked_at=now, updated_at=Place.updated_at)
    )
    return False


def _single_match(name: str, candidates: list[HoursCandidate]) -> str | None:
    wanted = normalise_name(name)
    same = [
        c for c in candidates if c.distance_m <= NEAR_RADIUS_M and normalise_name(c.name) == wanted
    ]
    return same[0].opening_hours if len(same) == 1 else None


async def fill_places(
    session: AsyncSession,
    source: HoursSource,
    place_ids: list[uuid.UUID],
    now: datetime,
    *,
    cap: DailyCap | None = None,
    max_calls: int | None = None,
    release: bool = False,
    refresh: bool = False,
) -> FillResult:
    """Fill the due places among `place_ids` (no hours, never checked or checked over 30 days
    ago); with `refresh` also the due places that have hours, after those without. Each Overpass
    call takes one unit of `cap` (instance-wide) and of `max_calls` (this call; places left over
    stay due). All lookups run first and the results are written afterwards; with `release` the
    read transaction is committed before the first lookup, so no transaction is held open across
    the network calls. The caller commits."""
    if not place_ids:
        return FillResult(0, False)
    conditions = [Place.id.in_(place_ids), Place.deleted_at.is_(None), _due(now)]
    if not refresh:
        conditions.append(Place.opening_hours.is_(None))
    due = (await session.scalars(select(Place).where(*conditions).order_by(*_DUE_ORDER))).all()
    seen = {p.id: (p.version, p.opening_hours) for p in due}
    names = {p.id: p.name for p in due}
    # Places without hours and places with hours are looked up as two separate groups.
    groups = [
        (
            [(p.id, oid) for p in group if (oid := _osm_id(p.external_ref)) is not None],
            [(p.id, p.name, *p.location) for p in group if _osm_id(p.external_ref) is None],
        )
        for group in (
            [p for p in due if p.opening_hours is None],
            [p for p in due if p.opening_hours is not None],
        )
    ]
    if release:
        await session.commit()
    calls = 0

    def may_call() -> bool:
        nonlocal calls
        if max_calls is not None and calls >= max_calls:
            return False
        if cap is not None and not cap.take():
            return False
        calls += 1
        return True

    outcomes: list[tuple[uuid.UUID, str | None]] = []
    stopped = False
    try:
        for by_osm, by_name in groups:
            if stopped:
                break
            for start in range(0, len(by_osm), MAX_HOURS_IDS):
                batch = by_osm[start : start + MAX_HOURS_IDS]
                if not may_call():
                    stopped = True
                    break
                found = await source.hours_by_ids(list(dict.fromkeys(oid for _, oid in batch)))
                outcomes += [(pid, found.get(oid)) for pid, oid in batch]
            for pid, name, lon, lat in [] if stopped else by_name:
                if not may_call():
                    stopped = True
                    break
                try:
                    candidates = await source.hours_near(name, lon, lat, NEAR_RADIUS_M)
                except PoiRateLimitedError:
                    raise
                except PoiError:
                    outcomes.append((pid, None))
                    stopped = True
                    break
                except ValueError:
                    outcomes.append((pid, None))
                    continue
                outcomes.append((pid, _single_match(names[pid], candidates)))
    except PoiRateLimitedError:
        logger.info("opening-hours fill stopped: provider rate limit")
        stopped = True
    except PoiError:
        logger.warning("opening-hours fill stopped: provider error")
        stopped = True
    filled = 0
    for pid, hours in outcomes:
        filled += await _store(session, pid, seen[pid], hours, now)
    return FillResult(filled, stopped)


async def current_trip_place_ids(
    session: AsyncSession, now: datetime, batch: int
) -> list[uuid.UUID]:
    """Due places (never checked or checked over 30 days ago) used by stops of live trips that
    end today or later or have no end date; places without hours first, then never-checked, then
    oldest check."""
    used = (
        select(Stop.place_id)
        .join(Day, Day.id == Stop.day_id)
        .join(Trip, Trip.id == Day.trip_id)
        .where(
            Stop.deleted_at.is_(None),
            Day.deleted_at.is_(None),
            Trip.deleted_at.is_(None),
            or_(Trip.end_date.is_(None), Trip.end_date >= now.date()),
        )
    )
    rows = await session.scalars(
        select(Place.id)
        .where(Place.id.in_(used), Place.deleted_at.is_(None), _due(now))
        .order_by(*_DUE_ORDER)
        .limit(batch)
    )
    return list(rows.all())


SessionScope = Callable[[], AbstractAsyncContextManager[AsyncSession]]
CHUNK = 25


async def fill_current_trips(
    scope: SessionScope,
    source: HoursSource,
    now: datetime,
    *,
    batch: int,
    cap: DailyCap,
    chunk: int = CHUNK,
) -> int:
    """The worker job: fill or refresh up to `batch` due places of current and upcoming trips.
    Each chunk of places runs in its own short transaction (`scope()` yields a session in one) so
    a slow provider never holds a transaction open for the whole run. Stops after a rate limit,
    the daily cap or a provider failure. Returns the number of places whose hours were written."""
    async with scope() as session:
        ids = await current_trip_place_ids(session, now, batch)
    filled = 0
    for start in range(0, len(ids), chunk):
        async with scope() as session:
            result = await fill_places(
                session, source, ids[start : start + chunk], now, cap=cap, refresh=True
            )
        filled += result.filled
        if result.stopped:
            break
    return filled
