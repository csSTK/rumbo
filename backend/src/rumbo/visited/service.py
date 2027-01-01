"""Where I've been: one user's visited countries, places, trips and stats.

Computed from the user's counted trips (member of any role, `count_in_visited`, not deleted, with
a start date). A day counts when it is live, dated on or before `today` and the user is not marked
absent. Countries and places come from the stay, lodging and stops of counted days plus the end
places of the user's transport bookings. Read-only; never touches share, export or AI code.
"""

import datetime as dt
import hashlib
import json
import uuid
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any, Literal
from zoneinfo import ZoneInfo

from pydantic import ValidationError
from sqlalchemy import ColumnElement, func, select, union
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.bookings.models import Booking
from rumbo.common.geo import haversine_m
from rumbo.holidays.service import day_date, place_country
from rumbo.pois.place_names import place_name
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
from rumbo.visited.models import VisitedCache
from rumbo.visited.schemas import (
    TripRefOut,
    VisitedCountryOut,
    VisitedOut,
    VisitedPlaceOut,
    VisitedStatsOut,
    VisitedTripOut,
    VisitOut,
)

# Bump when VisitedOut changes: part of the fingerprint, so older cached payloads are recomputed.
PAYLOAD_VERSION = 1
TRANSPORT_TYPES = ("flight", "train", "bus", "ferry")
Kind = Literal["stay", "lodging", "stop"]
_KIND_RANK: dict[Kind, int] = {"stay": 0, "lodging": 1, "stop": 2}


@dataclass
class _PlaceAcc:
    place: Place
    country: str | None
    kind: Kind
    visits: list[VisitOut] = field(default_factory=list)


def _booking_date(booking: Booking, start_place: Place | None) -> dt.date | None:
    if booking.starts_at is None:
        return None
    zone_name = booking.timezone or (start_place.timezone if start_place else None) or "UTC"
    try:
        zone = ZoneInfo(zone_name)
    except KeyError, ValueError:
        zone = ZoneInfo("UTC")
    return booking.starts_at.astimezone(zone).date()


def _stats(
    *,
    countries: set[str],
    places: set[uuid.UUID],
    trips: dict[uuid.UUID, tuple[str, dt.date, dt.date]],
    nights: int,
    km_driven: float,
    km_other: float,
) -> VisitedStatsOut:
    first = min(trips.items(), key=lambda kv: (kv[1][1], str(kv[0])), default=None)
    latest = max(trips.items(), key=lambda kv: (kv[1][2], str(kv[0])), default=None)
    return VisitedStatsOut(
        countries=len(countries),
        places=len(places),
        trips=len(trips),
        nights=nights,
        km_driven=round(km_driven, 1),
        km_other=round(km_other, 1),
        first_trip=TripRefOut(trip_id=first[0], name=first[1][0], date=first[1][1])
        if first
        else None,
        latest_trip=TripRefOut(trip_id=latest[0], name=latest[1][0], date=latest[1][2])
        if latest
        else None,
    )


async def compute_visited(session: AsyncSession, user_id: uuid.UUID, today: dt.date) -> VisitedOut:
    trips = list(
        (
            await session.scalars(
                select(Trip)
                .join(TripMember, TripMember.trip_id == Trip.id)
                .where(
                    TripMember.user_id == user_id,
                    TripMember.count_in_visited.is_(True),
                    Trip.deleted_at.is_(None),
                    Trip.start_date.is_not(None),
                )
            )
        ).all()
    )
    if not trips:
        return VisitedOut()
    trip_by_id = {t.id: t for t in trips}
    trip_ids = list(trip_by_id)

    # Counted days: live, dated <= today, not absent for me.
    absent = set(
        (
            await session.scalars(
                select(DayAbsence.day_id).where(
                    DayAbsence.trip_id.in_(trip_ids),
                    DayAbsence.user_id == user_id,
                    DayAbsence.deleted_at.is_(None),
                )
            )
        ).all()
    )
    counted: dict[uuid.UUID, tuple[Day, dt.date]] = {}
    for day in (
        await session.scalars(
            select(Day).where(Day.trip_id.in_(trip_ids), Day.deleted_at.is_(None))
        )
    ).all():
        date = day_date(trip_by_id[day.trip_id], day)
        if date is not None and date <= today and day.id not in absent:
            counted[day.id] = (day, date)

    # Places per counted day: stay, lodging, stops.
    day_ids = list(counted)
    stay_ids = {d.stay_id for d, _ in counted.values() if d.stay_id}
    lodging_ids = {d.lodging_id for d, _ in counted.values() if d.lodging_id}
    stay_place: dict[uuid.UUID, Place] = {}
    if stay_ids:
        rows = await session.execute(
            select(Stay.id, Place)
            .join(Place, Place.id == Stay.place_id)
            .where(Stay.id.in_(stay_ids), Stay.deleted_at.is_(None))
        )
        stay_place = {sid: p for sid, p in rows.all()}
    lodging_place: dict[uuid.UUID, Place] = {}
    if lodging_ids:
        rows = await session.execute(
            select(Lodging.id, Place)
            .join(Place, Place.id == Lodging.place_id)
            .where(Lodging.id.in_(lodging_ids), Lodging.deleted_at.is_(None))
        )
        lodging_place = {lid: p for lid, p in rows.all()}
    stops_by_day: dict[uuid.UUID, list[Place]] = defaultdict(list)
    live_stop_day: dict[uuid.UUID, uuid.UUID] = {}
    if day_ids:
        stop_rows = await session.execute(
            select(Stop.id, Stop.day_id, Place)
            .join(Place, Place.id == Stop.place_id)
            .where(Stop.day_id.in_(day_ids), Stop.deleted_at.is_(None))
            .order_by(Stop.day_id, Stop.position)
        )
        for stop_id, day_id, place in stop_rows.all():
            stops_by_day[day_id].append(place)
            live_stop_day[stop_id] = day_id

    accs: dict[uuid.UUID, _PlaceAcc] = {}
    # place id -> trip id -> years, for the per-place trip_ids/years
    place_trips: dict[uuid.UUID, set[uuid.UUID]] = defaultdict(set)
    place_dates: dict[uuid.UUID, list[dt.date]] = defaultdict(list)
    # (country, trip id) -> dates
    country_dates: dict[tuple[str, uuid.UUID], list[dt.date]] = defaultdict(list)
    trip_dates: dict[uuid.UUID, list[dt.date]] = defaultdict(list)

    for day, date in sorted(counted.values(), key=lambda dd: (dd[1], dd[0].position)):
        trip_dates[day.trip_id].append(date)
        found: list[tuple[Place, Kind]] = []
        if day.stay_id in stay_place:
            found.append((stay_place[day.stay_id], "stay"))
        if day.lodging_id in lodging_place:
            found.append((lodging_place[day.lodging_id], "lodging"))
        found.extend((p, "stop") for p in stops_by_day.get(day.id, []))
        seen_today: set[uuid.UUID] = set()
        for place, kind in found:
            country = place_country(place)
            acc = accs.get(place.id)
            if acc is None:
                acc = accs[place.id] = _PlaceAcc(place, country, kind)
            elif _KIND_RANK[kind] < _KIND_RANK[acc.kind]:
                acc.kind = kind
            if place.id not in seen_today:
                seen_today.add(place.id)
                acc.visits.append(VisitOut(trip_id=day.trip_id, day_id=day.id, date=date))
                place_trips[place.id].add(day.trip_id)
                place_dates[place.id].append(date)
            if country:
                country_dates[(country, day.trip_id)].append(date)

    # Transport bookings of mine on counted trips.
    km_other_by_year: dict[int, float] = defaultdict(float)
    bookings = (
        await session.scalars(
            select(Booking).where(
                Booking.trip_id.in_(trip_ids),
                Booking.type.in_(TRANSPORT_TYPES),
                Booking.deleted_at.is_(None),
            )
        )
    ).all()
    if bookings:
        place_ids = {
            pid for b in bookings for pid in (b.start_place_id, b.end_place_id) if pid is not None
        }
        places_by_id: dict[uuid.UUID, Place] = {}
        if place_ids:
            places_by_id = {
                p.id: p
                for p in (await session.scalars(select(Place).where(Place.id.in_(place_ids)))).all()
            }
        for b in bookings:
            if b.traveller_ids and user_id not in b.traveller_ids:
                continue
            start = places_by_id.get(b.start_place_id) if b.start_place_id else None
            end = places_by_id.get(b.end_place_id) if b.end_place_id else None
            date = _booking_date(b, start)
            if date is None or date > today:
                continue
            trip_dates[b.trip_id].append(date)
            for end_place in (start, end):
                country = place_country(end_place)
                if country:
                    country_dates[(country, b.trip_id)].append(date)
            if start is not None and end is not None:
                km = haversine_m(start.location, end.location) / 1000
                km_other_by_year[date.year] += km

    # Driving legs on counted days of road trips.
    km_driven_by_year: dict[int, float] = defaultdict(float)
    road_trip_ids = [t.id for t in trips if t.travel_style == "road_trip"]
    if road_trip_ids:
        legs = (
            await session.execute(
                select(RouteLeg.distance_m, RouteLeg.from_stop_id, RouteLeg.to_stop_id).where(
                    RouteLeg.trip_id.in_(road_trip_ids),
                    RouteLeg.mode == "drive",
                    RouteLeg.deleted_at.is_(None),
                )
            )
        ).all()
        # Legs of days that are not counted have no entry in live_stop_day.
        for distance_m, from_stop, to_stop in legs:
            leg_stop = from_stop if from_stop is not None else to_stop
            leg_day = live_stop_day.get(leg_stop) if leg_stop is not None else None
            if leg_day is None or leg_day not in counted:
                continue
            km_driven_by_year[counted[leg_day][1].year] += distance_m / 1000

    # Assemble.
    country_trip_years: dict[str, dict[uuid.UUID, set[int]]] = defaultdict(dict)
    for (code, tid), dates in country_dates.items():
        country_trip_years[code][tid] = {d.year for d in dates}

    places_out = [
        VisitedPlaceOut(
            id=pid,
            name=place_name(acc.place),
            lon=acc.place.location[0],
            lat=acc.place.location[1],
            country=acc.country,
            kind=acc.kind,
            years=sorted({d.year for d in place_dates[pid]}),
            trip_ids=sorted(place_trips[pid], key=str),
            visits=acc.visits,
        )
        for pid, acc in sorted(accs.items(), key=lambda kv: (place_name(kv[1].place), str(kv[0])))
    ]
    countries_out = [
        VisitedCountryOut(
            code=code,
            years=sorted({y for ys in per_trip.values() for y in ys}),
            trip_ids=sorted(per_trip, key=str),
        )
        for code, per_trip in sorted(country_trip_years.items())
    ]
    trips_out: list[VisitedTripOut] = []
    trip_span: dict[uuid.UUID, tuple[str, dt.date, dt.date]] = {}
    for tid, dates in trip_dates.items():
        trip = trip_by_id[tid]
        trip_span[tid] = (trip.title, min(dates), max(dates))
        trips_out.append(
            VisitedTripOut(
                id=tid,
                name=trip.title,
                travel_style=trip.travel_style,
                first_date=min(dates),
                last_date=max(dates),
                countries=sorted(c for (c, t) in country_dates if t == tid),
                years=sorted({d.year for d in dates}),
            )
        )
    trips_out.sort(key=lambda t: (t.first_date, str(t.id)))

    years = sorted({d.year for dates in trip_dates.values() for d in dates}, reverse=True)

    def stats_for(year: int | None) -> VisitedStatsOut:
        def in_year(d: dt.date) -> bool:
            return year is None or d.year == year

        spans: dict[uuid.UUID, tuple[str, dt.date, dt.date]] = {}
        for tid, dates in trip_dates.items():
            ds = [d for d in dates if in_year(d)]
            if ds:
                spans[tid] = (trip_by_id[tid].title, min(ds), max(ds))
        return _stats(
            countries={
                code for (code, _), dates in country_dates.items() if any(in_year(d) for d in dates)
            },
            places={pid for pid, ds in place_dates.items() if any(in_year(d) for d in ds)},
            trips=spans,
            nights=sum(1 for _, date in counted.values() if in_year(date)),
            km_driven=sum(v for y, v in km_driven_by_year.items() if year in (None, y)),
            km_other=sum(v for y, v in km_other_by_year.items() if year in (None, y)),
        )

    return VisitedOut(
        years=years,
        stats=stats_for(None),
        stats_by_year={y: stats_for(y) for y in years},
        countries=countries_out,
        places=places_out,
        trips=trips_out,
    )


async def _fingerprint(session: AsyncSession, user_id: uuid.UUID, today: dt.date) -> str:
    """Hash of everything compute_visited reads: today, my switches and counted trips, and for
    each involved table the row count, the summed `version` (bumped on every ORM update, so it
    moves even when `now()` does not) and the latest `updated_at`. Foreign writes and soft deletes
    change it; the cached payload is never read."""
    member_rows = (
        await session.execute(
            select(TripMember.trip_id, TripMember.count_in_visited)
            .where(TripMember.user_id == user_id)
            .order_by(TripMember.trip_id)
        )
    ).all()
    trip_rows = (
        await session.execute(
            select(
                Trip.id,
                Trip.version,
                Trip.start_date,
                Trip.deleted_at.is_(None),
                Trip.travel_style,
            )
            .join(TripMember, TripMember.trip_id == Trip.id)
            .where(TripMember.user_id == user_id, TripMember.count_in_visited.is_(True))
            .order_by(Trip.id)
        )
    ).all()
    parts: list[object] = [
        PAYLOAD_VERSION,
        str(today),
        [[str(t), f] for t, f in member_rows],
        [[str(r[0]), r[1], str(r[2]), r[3], r[4]] for r in trip_rows],
    ]
    ids = [r[0] for r in trip_rows if r[3] and r[2] is not None]
    if ids:
        day_ids = select(Day.id).where(Day.trip_id.in_(ids))
        checks: list[tuple[str, type, ColumnElement[bool]]] = [
            ("days", Day, Day.trip_id.in_(ids)),
            ("stays", Stay, Stay.trip_id.in_(ids)),
            ("lodgings", Lodging, Lodging.trip_id.in_(ids)),
            (
                "absences",
                DayAbsence,
                (DayAbsence.trip_id.in_(ids)) & (DayAbsence.user_id == user_id),
            ),
            ("bookings", Booking, Booking.trip_id.in_(ids)),
            ("legs", RouteLeg, RouteLeg.trip_id.in_(ids)),
            ("stops", Stop, Stop.day_id.in_(day_ids)),
        ]
        for name, model, where in checks:
            parts.append([name, *await _agg(session, model, where)])
        place_sub = union(
            select(Stop.place_id).where(Stop.day_id.in_(day_ids)),
            select(Stay.place_id).where(Stay.trip_id.in_(ids)),
            select(Lodging.place_id).where(Lodging.trip_id.in_(ids)),
            select(Booking.start_place_id).where(Booking.trip_id.in_(ids)),
            select(Booking.end_place_id).where(Booking.trip_id.in_(ids)),
        ).subquery()
        parts.append(
            [
                "places",
                *await _agg(session, Place, Place.id.in_(select(place_sub.c[0]))),
            ]
        )
    return hashlib.sha256(json.dumps(parts).encode()).hexdigest()


async def _agg(session: AsyncSession, model: Any, where: ColumnElement[bool]) -> list[object]:
    row = (
        await session.execute(
            select(
                func.count(), func.coalesce(func.sum(model.version), 0), func.max(model.updated_at)
            ).where(where)
        )
    ).one()
    return [row[0], int(row[1]), str(row[2])]


async def get_visited(session: AsyncSession, user_id: uuid.UUID, now: dt.datetime) -> VisitedOut:
    """The cached result when its fingerprint still matches, else compute, store and return."""
    today = now.date()
    fingerprint = await _fingerprint(session, user_id, today)
    cached = await session.get(VisitedCache, user_id)
    if cached is not None and cached.fingerprint == fingerprint:
        try:
            return VisitedOut.model_validate(cached.payload)
        except ValidationError:
            pass  # an older payload shape: recompute below
    result = await compute_visited(session, user_id, today)
    payload = result.model_dump(mode="json")
    stmt = pg_insert(VisitedCache).values(
        user_id=user_id, fingerprint=fingerprint, payload=payload, computed_at=now
    )
    await session.execute(
        stmt.on_conflict_do_update(
            index_elements=[VisitedCache.user_id],
            set_={"fingerprint": fingerprint, "payload": payload, "computed_at": now},
        ).execution_options(populate_existing=True)
    )
    return result
