"""Low-emission zone snapshot on driving legs: stored by `compute`, refilled by
`refresh_unchecked_zones`. Only the Overpass adapter and the router are faked."""

import asyncio
import time
import uuid

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.integrations.pois.base import PoiTimeoutError
from rumbo.integrations.routing import RoutingError
from rumbo.trips import legs
from rumbo.trips.models import Place, RouteLeg, Trip
from tests.helpers.routing import FakeRouter, _use
from tests.helpers.trips import _day, _stop, _trip
from tests.pois.test_emission_zones import FakeZoneSource, U, _zone

THROUGH = ((2.0, 41.2), (3.0, 41.2))  # crosses both arms of the U
AROUND = ((2.0, 41.95), (3.0, 41.95))  # passes above the U


@pytest.fixture
def maker(db_session: AsyncSession) -> async_sessionmaker[AsyncSession]:
    """Sessions on the test's own connection, so they see the uncommitted test data."""
    return async_sessionmaker(
        bind=db_session.bind, expire_on_commit=False, join_transaction_mode="create_savepoint"
    )


def _source() -> FakeZoneSource:
    return FakeZoneSource([_zone("relation/1", [U], name="Zona U", website="https://lez.example")])


async def _place_at(db: AsyncSession, lonlat: tuple[float, float]) -> str:
    place = Place(name="P", location=lonlat, country_code="ES", timezone="Europe/Madrid")
    db.add(place)
    await db.commit()
    return str(place.id)


async def _unrouted_trip(make_actor, db_session, line, **extra):  # type: ignore[no-untyped-def]
    """A trip with two stops and no stored leg (routing failed while the stops were added)."""
    a = await make_actor("a@example.com")
    router = FakeRouter()
    router.error = RoutingError("down")
    _use(a, router)
    t = await _trip(a, **{"vehicle_profile": "car", **extra})
    d = await _day(a, t)
    for lonlat in line:
        await _stop(a, t, d["id"], await _place_at(db_session, lonlat))
    router.error = None
    return a, uuid.UUID(t), router


async def _compute(db_session, trip_id, router, zones):  # type: ignore[no-untyped-def]
    trip = await db_session.get(Trip, trip_id)
    pairs = await legs.routable_pairs(db_session, trip_id)
    assert len(pairs) == 1
    await legs.compute(db_session, trip, router, pairs, zones)
    return list(await db_session.scalars(select(RouteLeg).where(RouteLeg.trip_id == trip_id)))


async def test_leg_through_a_zone_stores_the_snapshot(make_actor, db_session, maker) -> None:  # type: ignore[no-untyped-def]
    a, t, router = await _unrouted_trip(make_actor, db_session, THROUGH)
    (leg,) = await _compute(db_session, t, router, legs.ZoneCheck(maker, _source()))
    assert leg.low_emission_zones == [
        {
            "osm_ref": "relation/1",
            "name": "Zona U",
            "country_code": "ES",
            "website": "https://lez.example",
        }
    ]


async def test_leg_around_a_zone_stores_an_empty_list(make_actor, db_session, maker) -> None:  # type: ignore[no-untyped-def]
    a, t, router = await _unrouted_trip(make_actor, db_session, AROUND)
    (leg,) = await _compute(db_session, t, router, legs.ZoneCheck(maker, _source()))
    assert leg.low_emission_zones == []


async def test_failing_source_stores_null_and_still_computes_the_leg(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker, caplog
) -> None:
    a, t, router = await _unrouted_trip(make_actor, db_session, THROUGH)
    source = _source()
    source.error = PoiTimeoutError("slow")
    (leg,) = await _compute(db_session, t, router, legs.ZoneCheck(maker, source))
    assert leg.low_emission_zones is None
    assert leg.distance_m == 1000 and leg.duration_s == 600
    assert "2.0" not in caplog.text and "41.2" not in caplog.text


async def test_unexpected_source_exception_stores_null(make_actor, db_session, maker) -> None:  # type: ignore[no-untyped-def]
    a, t, router = await _unrouted_trip(make_actor, db_session, THROUGH)
    source = _source()
    source.error = RuntimeError("boom")
    (leg,) = await _compute(db_session, t, router, legs.ZoneCheck(maker, source))
    assert leg.low_emission_zones is None and leg.distance_m == 1000


async def test_city_trip_walking_leg_stays_null_and_never_calls_the_source(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker
) -> None:
    a, t, router = await _unrouted_trip(
        make_actor, db_session, ((2.2, 41.2), (2.25, 41.2)), travel_style="city_trip"
    )
    source = _source()
    (leg,) = await _compute(db_session, t, router, legs.ZoneCheck(maker, source))
    assert leg.mode == "walk" and leg.low_emission_zones is None
    assert source.calls == []


async def test_without_a_zone_check_the_snapshot_stays_null(make_actor, db_session) -> None:  # type: ignore[no-untyped-def]
    a, t, router = await _unrouted_trip(make_actor, db_session, THROUGH)
    (leg,) = await _compute(db_session, t, router, None)
    assert leg.low_emission_zones is None


async def test_refresh_fills_a_null_leg_and_bumps_its_version(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker
) -> None:
    a, t, router = await _unrouted_trip(make_actor, db_session, THROUGH)
    (leg,) = await _compute(db_session, t, router, None)
    before = leg.version
    assert await legs.refresh_unchecked_zones(maker, _source(), t, 5) == 1
    await db_session.refresh(leg)
    assert [z["osm_ref"] for z in leg.low_emission_zones] == ["relation/1"]
    assert leg.version == before + 1
    # Checked legs are not checked again.
    source = _source()
    assert await legs.refresh_unchecked_zones(maker, source, t, 5) == 0
    assert source.calls == []


async def test_refresh_respects_the_limit(make_actor, db_session, maker) -> None:  # type: ignore[no-untyped-def]
    a = await make_actor("a@example.com")
    router = FakeRouter()
    _use(a, router)
    t = await _trip(a, vehicle_profile="car")
    d = await _day(a, t)
    for lonlat in (THROUGH[0], THROUGH[1], (3.1, 41.2)):
        await _stop(a, t, d["id"], await _place_at(db_session, lonlat))
    rows = list(await db_session.scalars(select(RouteLeg).where(RouteLeg.trip_id == t)))
    assert len(rows) == 2 and all(r.low_emission_zones is None for r in rows)
    assert await legs.refresh_unchecked_zones(maker, _source(), uuid.UUID(t), 1) == 1
    for r in rows:
        await db_session.refresh(r)
    assert sorted(r.low_emission_zones is None for r in rows) == [False, True]


async def test_refresh_leaves_a_leg_null_when_the_source_fails(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker
) -> None:
    a, t, router = await _unrouted_trip(make_actor, db_session, THROUGH)
    (leg,) = await _compute(db_session, t, router, None)
    source = _source()
    source.error = PoiTimeoutError("slow")
    assert await legs.refresh_unchecked_zones(maker, source, t, 5) == 0
    await db_session.refresh(leg)
    assert leg.low_emission_zones is None


async def test_adding_a_stop_stores_the_snapshot_by_default(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker, monkeypatch
) -> None:
    source = _source()
    monkeypatch.setattr(legs, "_zone_check_factory", lambda: legs.ZoneCheck(maker, source))
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    t = await _trip(a, vehicle_profile="car")
    d = await _day(a, t)
    for lonlat in THROUGH:
        await _stop(a, t, d["id"], await _place_at(db_session, lonlat))
    (leg,) = await db_session.scalars(select(RouteLeg).where(RouteLeg.trip_id == t))
    assert [z["osm_ref"] for z in leg.low_emission_zones] == ["relation/1"]


async def test_adding_a_stop_to_a_city_trip_never_calls_the_source(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker, monkeypatch
) -> None:
    source = _source()
    monkeypatch.setattr(legs, "_zone_check_factory", lambda: legs.ZoneCheck(maker, source))
    a = await make_actor("a@example.com")
    _use(a, FakeRouter())
    t = await _trip(a, travel_style="city_trip")
    d = await _day(a, t)
    for lonlat in ((2.2, 41.2), (2.25, 41.2)):
        await _stop(a, t, d["id"], await _place_at(db_session, lonlat))
    (leg,) = await db_session.scalars(select(RouteLeg).where(RouteLeg.trip_id == t))
    assert leg.mode == "walk" and leg.low_emission_zones is None
    assert source.calls == []


def test_default_zone_check_uses_the_app_session_maker_and_overpass(monkeypatch) -> None:  # type: ignore[no-untyped-def]
    from rumbo.integrations.pois.overpass import OverpassClient

    sentinel = object()
    monkeypatch.setattr(legs, "get_sessionmaker", lambda: sentinel)
    check = legs.default_zone_check()
    assert check is not None and check.session_maker is sentinel
    assert isinstance(check.source, OverpassClient)


def test_default_zone_check_is_none_when_it_cannot_be_built(monkeypatch) -> None:  # type: ignore[no-untyped-def]
    def broken():  # type: ignore[no-untyped-def]
        raise RuntimeError("no database")

    monkeypatch.setattr(legs, "get_sessionmaker", broken)
    assert legs.default_zone_check() is None


class _SlowSource(FakeZoneSource):
    async def search_emission_zones(self, bbox):  # type: ignore[no-untyped-def]
        await asyncio.sleep(30)
        return []


async def test_compute_stops_looking_up_zones_when_the_budget_runs_out(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker, monkeypatch
) -> None:
    monkeypatch.setattr(legs, "ZONE_BUDGET_S", 0.3)
    a, t, router = await _unrouted_trip(make_actor, db_session, THROUGH)
    started = time.monotonic()
    (leg,) = await _compute(db_session, t, router, legs.ZoneCheck(maker, _SlowSource()))
    assert time.monotonic() - started < 10
    assert leg.low_emission_zones is None
    assert leg.distance_m == 1000 and leg.duration_s == 600


async def test_refresh_stops_when_the_budget_runs_out(  # type: ignore[no-untyped-def]
    make_actor, db_session, maker, monkeypatch
) -> None:
    a, t, router = await _unrouted_trip(make_actor, db_session, THROUGH)
    (leg,) = await _compute(db_session, t, router, None)
    monkeypatch.setattr(legs, "ZONE_BUDGET_S", 0.3)
    started = time.monotonic()
    assert await legs.refresh_unchecked_zones(maker, _SlowSource(), t, 5) == 0
    assert time.monotonic() - started < 10
    await db_session.refresh(leg)
    assert leg.low_emission_zones is None
