"""Opening-hours fill: Overpass is faked at the adapter, the DB is real."""

import uuid
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.daily_cap import DailyCap
from rumbo.integrations.pois import PoiError, PoiRateLimitedError
from rumbo.integrations.pois.overpass import HoursCandidate
from rumbo.pois.hours_fill import fill_current_trips, fill_places, normalise_name
from rumbo.trips.models import Day, Place, Stop, Trip
from tests.helpers.sync import _id, invite, place_change, pull, push, trip_change, txn_since

NOW = datetime(2026, 12, 14, 9, tzinfo=UTC)


class FakeHours:
    def __init__(self) -> None:
        self.by_ids: dict[str, str | None] = {}
        self.near: list[HoursCandidate] = []
        self.id_calls: list[list[str]] = []
        self.near_calls: list[tuple[str, float, float, int]] = []
        self.error: Exception | None = None
        self.before_return = None  # async hook, runs before a lookup answers

    async def hours_by_ids(self, osm_ids):  # type: ignore[no-untyped-def]
        self.id_calls.append(list(osm_ids))
        if self.before_return:
            await self.before_return()
        if self.error:
            raise self.error
        return {k: v for k, v in self.by_ids.items() if k in osm_ids}

    async def hours_near(self, name, lon, lat, radius_m=50):  # type: ignore[no-untyped-def]
        self.near_calls.append((name, lon, lat, radius_m))
        if self.error:
            raise self.error
        return list(self.near)


async def _place(
    db: AsyncSession, name: str = "Museu", ref: str | None = "osm:node/1", **extra
) -> Place:  # type: ignore[no-untyped-def]
    p = Place(
        name=name,
        location=(-9.14, 38.71),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=ref,
        **extra,
    )
    db.add(p)
    await db.flush()
    return p


async def _reload(db: AsyncSession, place: Place) -> Place:
    await db.refresh(place)
    return place


def _cand(name: str, dist: float, hours: str | None = "Mo-Fr 09:00-17:00", osm="node/9"):  # type: ignore[no-untyped-def]
    return HoursCandidate(osm_id=osm, name=name, opening_hours=hours, distance_m=dist)


def test_normalise_name_strips_accents_case_and_spaces() -> None:
    assert normalise_name("  Café   DE  la Paix ") == "cafe de la paix"
    assert normalise_name("Straße") == normalise_name("STRASSE")


async def test_osm_place_gets_hours_by_id_and_is_stamped(db_session: AsyncSession) -> None:
    p = await _place(db_session)
    src = FakeHours()
    src.by_ids = {"node/1": "Mo-Su 10:00-18:00"}
    assert (await fill_places(db_session, src, [p.id], NOW)).filled == 1
    await _reload(db_session, p)
    assert p.opening_hours == "Mo-Su 10:00-18:00"
    assert p.opening_hours_checked_at == NOW
    assert src.id_calls == [["node/1"]] and src.near_calls == []


async def test_osm_place_without_tag_or_missing_is_stamped_only(db_session: AsyncSession) -> None:
    a = await _place(db_session, ref="osm:node/1")
    b = await _place(db_session, ref="osm:way/2")
    src = FakeHours()
    src.by_ids = {"node/1": None}  # way/2 is not returned at all
    assert (await fill_places(db_session, src, [a.id, b.id], NOW)).filled == 0
    for p in (a, b):
        await _reload(db_session, p)
        assert p.opening_hours is None and p.opening_hours_checked_at == NOW


async def test_same_name_candidate_within_50m_fills(db_session: AsyncSession) -> None:
    p = await _place(db_session, name="Café Central", ref=None)
    src = FakeHours()
    src.near = [_cand("CAFE  central", 30.0)]
    assert (await fill_places(db_session, src, [p.id], NOW)).filled == 1
    await _reload(db_session, p)
    assert p.opening_hours == "Mo-Fr 09:00-17:00" and p.opening_hours_checked_at == NOW
    assert src.near_calls == [("Café Central", -9.14, 38.71, 50)]


@pytest.mark.parametrize(
    "candidates",
    [
        [_cand("Museu", 60.0)],
        [_cand("Museu Nacional", 10.0)],
        [_cand("Museu", 10.0, osm="node/5"), _cand("museu", 20.0, osm="node/6")],
        [_cand("Museu", 10.0, hours=None)],
        [],
    ],
    ids=["too-far", "other-name", "two-matches", "match-without-hours", "none"],
)
async def test_near_misses_do_not_fill_but_stamp(
    db_session: AsyncSession, candidates: list[HoursCandidate]
) -> None:
    p = await _place(db_session, name="Museu", ref="maptiler:abc")
    src = FakeHours()
    src.near = candidates
    assert (await fill_places(db_session, src, [p.id], NOW)).filled == 0
    await _reload(db_session, p)
    assert p.opening_hours is None and p.opening_hours_checked_at == NOW


async def test_recently_checked_place_is_not_queried(db_session: AsyncSession) -> None:
    fresh = await _place(
        db_session, ref="osm:node/1", opening_hours_checked_at=NOW - timedelta(days=10)
    )
    stale = await _place(
        db_session, ref="osm:node/2", opening_hours_checked_at=NOW - timedelta(days=31)
    )
    src = FakeHours()
    src.by_ids = {"node/1": "24/7", "node/2": "24/7"}
    assert (await fill_places(db_session, src, [fresh.id, stale.id], NOW)).filled == 1
    assert src.id_calls == [["node/2"]]
    await _reload(db_session, fresh)
    assert fresh.opening_hours is None


async def test_place_with_hours_or_deleted_is_never_queried(db_session: AsyncSession) -> None:
    has = await _place(db_session, ref="osm:node/1", opening_hours="Mo 10:00-11:00")
    gone = await _place(db_session, ref="osm:node/2", deleted_at=NOW)
    src = FakeHours()
    src.by_ids = {"node/1": "24/7", "node/2": "24/7"}
    assert (await fill_places(db_session, src, [has.id, gone.id], NOW)).filled == 0
    assert src.id_calls == []
    await _reload(db_session, has)
    assert has.opening_hours == "Mo 10:00-11:00"


async def test_concurrent_write_is_not_overwritten(db_session: AsyncSession) -> None:
    p = await _place(db_session)
    pid = p.id
    src = FakeHours()
    src.by_ids = {"node/1": "Mo-Su 10:00-18:00"}

    async def concurrent_write() -> None:
        await db_session.execute(
            update(Place).where(Place.id == pid).values(opening_hours="Sa 08:00-09:00")
        )

    src.before_return = concurrent_write
    assert (await fill_places(db_session, src, [p.id], NOW)).filled == 0
    db_session.expire_all()
    p = await db_session.get(Place, pid)
    assert p.opening_hours == "Sa 08:00-09:00"


async def test_fill_bumps_version(db_session: AsyncSession) -> None:
    p = await _place(db_session)
    before = p.version
    src = FakeHours()
    src.by_ids = {"node/1": "24/7"}
    await fill_places(db_session, src, [p.id], NOW)
    await _reload(db_session, p)
    assert p.version == before + 1


async def test_ids_are_batched_by_fifty(db_session: AsyncSession) -> None:
    places = [await _place(db_session, ref=f"osm:node/{i + 1}") for i in range(51)]
    src = FakeHours()
    await fill_places(db_session, src, [p.id for p in places], NOW)
    assert sorted(len(c) for c in src.id_calls) == [1, 50]


async def test_rate_limit_stops_without_writes(db_session: AsyncSession) -> None:
    a = await _place(db_session, ref="osm:node/1")
    b = await _place(db_session, name="B", ref=None)
    src = FakeHours()
    src.error = PoiRateLimitedError("slow down", 30)
    assert (await fill_places(db_session, src, [a.id, b.id], NOW)).filled == 0
    assert len(src.id_calls) + len(src.near_calls) == 1  # stopped after the first 429
    for p in (a, b):
        await _reload(db_session, p)
        assert p.opening_hours is None and p.opening_hours_checked_at is None


async def test_provider_error_on_ids_writes_nothing(db_session: AsyncSession) -> None:
    p = await _place(db_session)
    src = FakeHours()
    src.error = PoiError("invalid response")
    assert (await fill_places(db_session, src, [p.id], NOW)).filled == 0
    await _reload(db_session, p)
    assert p.opening_hours_checked_at is None


async def test_provider_error_on_one_name_lookup_stamps_that_place_and_stops(
    db_session: AsyncSession,
) -> None:
    a = await _place(db_session, name="A", ref=None)
    b = await _place(db_session, name="B", ref=None)
    src = FakeHours()
    src.error = PoiError("invalid response")
    await fill_places(db_session, src, [a.id, b.id], NOW)
    assert len(src.near_calls) == 1
    stamped = [
        p.opening_hours_checked_at
        for p in [await _reload(db_session, a), await _reload(db_session, b)]
    ]
    assert sorted(s is not None for s in stamped) == [False, True]


async def test_daily_cap_limits_calls(db_session: AsyncSession) -> None:
    places = [await _place(db_session, name=f"P{i}", ref=None) for i in range(3)]
    src = FakeHours()
    result = await fill_places(db_session, src, [p.id for p in places], NOW, cap=DailyCap(2))
    assert result.filled == 0 and result.stopped
    assert len(src.near_calls) == 2


async def _trip_with_stop(db: AsyncSession, place: Place, start, end) -> Trip:  # type: ignore[no-untyped-def]
    trip = Trip(title="T", travel_style="road_trip", start_date=start, end_date=end)
    db.add(trip)
    await db.flush()
    day = Day(trip_id=trip.id, position=0)
    db.add(day)
    await db.flush()
    db.add(Stop(day_id=day.id, position=0, place_id=place.id))
    await db.flush()
    return trip


async def test_job_selects_places_of_current_and_upcoming_trips_only(
    db_session: AsyncSession,
) -> None:
    today = NOW.date()
    current = await _place(db_session, ref="osm:node/1")
    upcoming = await _place(db_session, ref="osm:node/2")
    past = await _place(db_session, ref="osm:node/3")
    unused = await _place(db_session, ref="osm:node/4")
    await _trip_with_stop(db_session, current, today - timedelta(days=1), today + timedelta(days=2))
    await _trip_with_stop(db_session, upcoming, today + timedelta(days=30), None)
    await _trip_with_stop(db_session, past, today - timedelta(days=9), today - timedelta(days=3))
    src = FakeHours()
    src.by_ids = {f"node/{i}": "24/7" for i in (1, 2, 3, 4)}
    assert await fill_current_trips(_scope(db_session), src, NOW, batch=200, cap=DailyCap(100)) == 2
    for p, expected in ((current, "24/7"), (upcoming, "24/7"), (past, None), (unused, None)):
        assert (await _reload(db_session, p)).opening_hours == expected


async def test_job_respects_batch_and_oldest_checked_first(db_session: AsyncSession) -> None:
    today = NOW.date()
    never = await _place(db_session, ref="osm:node/1")
    old = await _place(
        db_session, ref="osm:node/2", opening_hours_checked_at=NOW - timedelta(days=60)
    )
    older = await _place(
        db_session, ref="osm:node/3", opening_hours_checked_at=NOW - timedelta(days=90)
    )
    for p in (never, old, older):
        await _trip_with_stop(db_session, p, today, None)
    src = FakeHours()
    await fill_current_trips(_scope(db_session), src, NOW, batch=2, cap=DailyCap(100))
    assert sorted(i for call in src.id_calls for i in call) == ["node/1", "node/3"]


async def test_job_stops_after_rate_limit(db_session: AsyncSession) -> None:
    today = NOW.date()
    for i in range(3):
        p = await _place(db_session, name=f"P{i}", ref=None)
        await _trip_with_stop(db_session, p, today, None)
    src = FakeHours()
    src.error = PoiRateLimitedError("slow down", 30)
    await fill_current_trips(_scope(db_session), src, NOW, batch=200, cap=DailyCap(100))
    assert len(src.near_calls) == 1


async def test_filled_place_reaches_second_member_with_higher_version(
    make_actor, db_session: AsyncSession
) -> None:
    a = await make_actor("a@example.com")
    b = await make_actor("b@example.com")
    t, p, d, s = _id(), _id(), _id(), _id()
    from tests.helpers.sync import change

    r = await push(
        a,
        trip_change(t),
        place_change(p),
        change("days", d, {"trip_id": t, "title": "Day 1"}),
        change("stops", s, {"day_id": d, "place_id": p, "kind": "sight", "position": 0}),
    )
    assert r.status_code == 200, r.text
    await invite(a, t, "b@example.com", "editor")
    row = next(x for x in (await pull(b))["places"] if x["id"] == p)
    place = await db_session.get(Place, uuid.UUID(p))
    place.external_ref = "osm:node/77"
    await db_session.flush()
    src = FakeHours()
    src.by_ids = {"node/77": "Mo-Su 08:00-20:00"}
    assert (await fill_places(db_session, src, [place.id], NOW)).filled == 1
    after = next(x for x in (await pull(b, await txn_since(db_session)))["places"] if x["id"] == p)
    assert after["opening_hours"] == "Mo-Su 08:00-20:00"
    assert after["version"] > row["version"]
    assert (await db_session.scalar(select(Place.version).where(Place.id == place.id))) == after[
        "version"
    ]


def _scope(session: AsyncSession):  # type: ignore[no-untyped-def]
    @asynccontextmanager
    async def scope():  # type: ignore[no-untyped-def]
        yield session

    return scope
