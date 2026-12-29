"""Low-emission zone service: cells, caching, polygon assembly and line intersection in PostGIS.

Only the Overpass adapter is faked; everything else runs on the PostGIS test database.
"""

import datetime as dt
import logging
from collections.abc import AsyncIterator

import pytest
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.pool import NullPool

from rumbo.integrations.pois.base import (
    BBox,
    EmissionZoneResult,
    EmissionZoneRing,
    PoiRateLimitedError,
    PoiTimeoutError,
)
from rumbo.pois import emission_zones as lez
from rumbo.pois.models import LezAreaFetch, LowEmissionZone

type Pts = list[tuple[float, float]]


class FakeZoneSource:
    def __init__(self, zones: list[EmissionZoneResult] | None = None) -> None:
        self.zones = zones or []
        self.error: Exception | None = None
        self.calls: list[BBox] = []

    async def search_emission_zones(self, bbox: BBox) -> list[EmissionZoneResult]:
        self.calls.append(bbox)
        if self.error:
            raise self.error
        return list(self.zones)


def _zone(
    ref: str,
    outer: list[Pts],
    inner: list[Pts] | None = None,
    *,
    name: str | None = "Zone",
    website: str | None = None,
    country: str | None = None,
) -> EmissionZoneResult:
    rings = [EmissionZoneRing("outer", p) for p in outer]
    rings += [EmissionZoneRing("inner", p) for p in inner or []]
    return EmissionZoneResult(ref, "low_emission_zone", name, website, country, rings)


# U shape in cell 2:41, open at the top: arms x 2.1-2.3 and 2.7-2.9, notch x 2.3-2.7 above y 41.3.
U: Pts = [
    (2.1, 41.1), (2.9, 41.1), (2.9, 41.9), (2.7, 41.9), (2.7, 41.3),
    (2.3, 41.3), (2.3, 41.9), (2.1, 41.9), (2.1, 41.1),
]  # fmt: skip
SQUARE: Pts = [(2.1, 41.1), (2.9, 41.1), (2.9, 41.9), (2.1, 41.9), (2.1, 41.1)]
HOLE: Pts = [(2.4, 41.4), (2.6, 41.4), (2.6, 41.6), (2.4, 41.6), (2.4, 41.4)]


@pytest.fixture
async def maker(database_url: str) -> AsyncIterator[async_sessionmaker[AsyncSession]]:
    engine = create_async_engine(database_url, poolclass=NullPool)
    session_maker = async_sessionmaker(engine, expire_on_commit=False)

    async def clean() -> None:
        async with session_maker() as s, s.begin():
            await s.execute(delete(LowEmissionZone))
            await s.execute(delete(LezAreaFetch))

    await clean()
    try:
        yield session_maker
    finally:
        await clean()
        await engine.dispose()


async def _refs(maker: async_sessionmaker[AsyncSession], line: Pts) -> list[str] | None:
    hits = await lez.check_leg(maker, FakeZoneSource(), line)
    return None if hits is None else [h.osm_ref for h in hits]


async def test_line_through_both_arms_of_a_concave_zone_is_a_hit(maker) -> None:  # type: ignore[no-untyped-def]
    source = FakeZoneSource([_zone("relation/1", [U])])
    hits = await lez.check_leg(maker, source, [(2.05, 41.6), (2.95, 41.6)])
    assert hits is not None
    assert [h.osm_ref for h in hits] == ["relation/1"]


async def test_line_through_the_notch_is_not_a_hit(maker) -> None:  # type: ignore[no-untyped-def]
    source = FakeZoneSource([_zone("relation/1", [U])])
    assert await lez.check_leg(maker, source, [(2.35, 41.5), (2.65, 41.5)]) == []


async def test_outer_ring_given_as_joined_member_lines_is_assembled(maker) -> None:  # type: ignore[no-untyped-def]
    halves = [U[:4], U[3:]]
    source = FakeZoneSource([_zone("relation/1", halves)])
    assert await lez.check_leg(maker, source, [(2.05, 41.6), (2.15, 41.6)]) != []
    assert await lez.check_leg(maker, source, [(2.4, 41.5), (2.6, 41.5)]) == []


async def test_line_only_inside_a_hole_is_not_a_hit(maker) -> None:  # type: ignore[no-untyped-def]
    source = FakeZoneSource([_zone("relation/2", [SQUARE], [HOLE])])
    assert await lez.check_leg(maker, source, [(2.45, 41.5), (2.55, 41.5)]) == []
    crossing = await lez.check_leg(maker, source, [(2.45, 41.5), (2.8, 41.5)])
    assert crossing is not None
    assert [h.osm_ref for h in crossing] == ["relation/2"]


async def test_second_check_of_the_same_area_makes_no_source_call(maker) -> None:  # type: ignore[no-untyped-def]
    source = FakeZoneSource([_zone("relation/1", [U])])
    line = [(2.05, 41.6), (2.95, 41.6)]
    await lez.check_leg(maker, source, line)
    again = await lez.check_leg(maker, source, [(2.2, 41.2), (2.8, 41.8)])
    assert len(source.calls) == 1
    assert again is not None
    assert [h.osm_ref for h in again] == ["relation/1"]


async def test_cell_older_than_30_days_is_fetched_again(maker) -> None:  # type: ignore[no-untyped-def]
    source = FakeZoneSource([])
    line = [(2.2, 41.2), (2.8, 41.8)]
    await lez.check_leg(maker, source, line)
    async with maker() as s, s.begin():
        old = dt.datetime.now(dt.UTC) - dt.timedelta(days=31)
        await s.execute(update(LezAreaFetch).values(fetched_at=old))
    await lez.check_leg(maker, source, line)
    assert len(source.calls) == 2


@pytest.mark.parametrize("error", [PoiTimeoutError("t"), PoiRateLimitedError("r"), ValueError("v")])
async def test_failing_source_marks_the_cell_failed_and_is_not_retried_within_an_hour(  # type: ignore[no-untyped-def]
    maker, error: Exception
) -> None:
    source = FakeZoneSource()
    source.error = error
    line = [(2.2, 41.2), (2.8, 41.8)]
    assert await lez.check_leg(maker, source, line) is None
    async with maker() as s:
        row = (await s.execute(select(LezAreaFetch))).scalar_one()
    assert (row.cell, row.failed) == ("2:41", True)
    assert await lez.check_leg(maker, source, line) is None
    assert len(source.calls) == 1


async def test_failed_cell_is_retried_after_an_hour_and_recovers(maker) -> None:  # type: ignore[no-untyped-def]
    source = FakeZoneSource([_zone("relation/1", [U])])
    source.error = PoiTimeoutError("t")
    line = [(2.2, 41.2), (2.8, 41.8)]
    await lez.check_leg(maker, source, line)
    async with maker() as s, s.begin():
        old = dt.datetime.now(dt.UTC) - dt.timedelta(hours=2)
        await s.execute(update(LezAreaFetch).values(fetched_at=old))
    source.error = None
    hits = await lez.check_leg(maker, source, line)
    assert hits is not None
    assert len(source.calls) == 2
    async with maker() as s:
        assert (await s.execute(select(LezAreaFetch.failed))).scalar_one() is False


async def test_one_failing_cell_makes_the_whole_leg_unknown(maker) -> None:  # type: ignore[no-untyped-def]
    class Flaky(FakeZoneSource):
        async def search_emission_zones(self, bbox: BBox) -> list[EmissionZoneResult]:
            if bbox[0] == 3.0:
                raise PoiTimeoutError("t")
            return await super().search_emission_zones(bbox)

    assert await lez.check_leg(maker, Flaky(), [(2.5, 41.5), (3.5, 41.5)]) is None


async def test_broken_ring_is_skipped_and_logged_while_other_zones_are_stored(  # type: ignore[no-untyped-def]
    maker, caplog: pytest.LogCaptureFixture
) -> None:
    broken = _zone("relation/9", [[(2.1, 41.1), (2.9, 41.1), (2.9, 41.9)]])
    good = _zone("relation/1", [SQUARE])
    source = FakeZoneSource([broken, good])
    with caplog.at_level(logging.WARNING, logger=lez.logger.name):
        hits = await lez.check_leg(maker, source, [(2.2, 41.2), (2.8, 41.8)])
    assert hits is not None
    assert [h.osm_ref for h in hits] == ["relation/1"]
    assert "relation/9" in caplog.text
    assert "2.9" not in caplog.text
    async with maker() as s:
        refs = set((await s.execute(select(LowEmissionZone.osm_ref))).scalars())
    assert refs == {"relation/1"}


async def test_country_comes_from_the_point_on_surface_not_the_tag(maker) -> None:  # type: ignore[no-untyped-def]
    berlin: Pts = [(13.3, 52.4), (13.5, 52.4), (13.5, 52.6), (13.3, 52.6), (13.3, 52.4)]
    source = FakeZoneSource([_zone("relation/5", [berlin], country="FR")])
    hits = await lez.check_leg(maker, source, [(13.35, 52.45), (13.45, 52.55)])
    assert hits is not None
    assert [(h.osm_ref, h.country_code) for h in hits] == [("relation/5", "DE")]


async def test_refetch_updates_name_website_and_geometry_without_duplicating(maker) -> None:  # type: ignore[no-untyped-def]
    first = FakeZoneSource([_zone("relation/1", [SQUARE], name="Old", website=None)])
    line = [(2.2, 41.2), (2.8, 41.8)]
    await lez.ensure_zones(maker, first, line)
    async with maker() as s, s.begin():
        old = dt.datetime.now(dt.UTC) - dt.timedelta(days=40)
        await s.execute(update(LezAreaFetch).values(fetched_at=old))
    small: Pts = [(2.1, 41.1), (2.3, 41.1), (2.3, 41.3), (2.1, 41.3), (2.1, 41.1)]
    second = FakeZoneSource([_zone("relation/1", [small], name="New", website="https://z.example")])
    await lez.ensure_zones(maker, second, line)
    async with maker() as s:
        rows = (await s.execute(select(LowEmissionZone))).scalars().all()
    assert len(rows) == 1
    assert (rows[0].name, rows[0].website) == ("New", "https://z.example")
    assert max(x for x, _ in rows[0].geom[0][0]) == pytest.approx(2.3)


async def test_hits_are_sorted_by_country_then_name_and_carry_details(maker) -> None:  # type: ignore[no-untyped-def]
    es: Pts = [(2.1, 41.1), (2.4, 41.1), (2.4, 41.4), (2.1, 41.4), (2.1, 41.1)]
    source = FakeZoneSource(
        [
            _zone("relation/2", [es], name="Zeta", website="https://z.example"),
            _zone("relation/3", [es], name="Alpha"),
        ]
    )
    hits = await lez.check_leg(maker, source, [(2.15, 41.15), (2.35, 41.35)])
    assert hits is not None
    assert [(h.name, h.country_code, h.website) for h in hits] == [
        ("Alpha", "ES", None),
        ("Zeta", "ES", "https://z.example"),
    ]


def test_cells_follow_the_line_through_corners_and_cross_boundaries() -> None:
    assert lez.cells_for_line([(2.2, 41.2), (2.8, 41.8)]) == [(2, 41)]
    assert set(lez.cells_for_line([(2.5, 41.5), (4.5, 42.5)])) == {
        (2, 41), (3, 41), (3, 42), (4, 42),
    }  # fmt: skip
    assert set(lez.cells_for_line([(-0.5, -0.5), (0.5, 0.5)])) == {(-1, -1), (0, 0)}
    assert lez.cells_for_line([]) == []


async def test_line_over_more_than_the_cell_cap_is_unknown_and_fetches_only_the_cap(maker) -> None:  # type: ignore[no-untyped-def]
    source = FakeZoneSource()
    line = [(0.5, 41.5), (50.5, 41.5)]
    assert await lez.check_leg(maker, source, line) is None
    assert len(source.calls) == lez.MAX_LEZ_CELLS


async def test_non_geometry_db_error_while_storing_does_not_mark_the_cell_fetched(  # type: ignore[no-untyped-def]
    maker, monkeypatch: pytest.MonkeyPatch
) -> None:
    from sqlalchemy.exc import OperationalError

    async def boom(session, zone, now):  # type: ignore[no-untyped-def]
        raise OperationalError("INSERT", {}, Exception("deadlock detected"))

    monkeypatch.setattr(lez, "_store_zone", boom)
    source = FakeZoneSource([_zone("relation/1", [SQUARE])])
    line = [(2.2, 41.2), (2.8, 41.8)]
    assert await lez.check_leg(maker, source, line) is None
    async with maker() as s:
        row = (await s.execute(select(LezAreaFetch))).scalar_one()
    assert row.failed is True
    monkeypatch.undo()
    hits = await lez.check_leg(maker, source, line)  # still in backoff: unknown, no new call
    assert hits is None
    assert len(source.calls) == 1


async def test_quotes_and_sql_in_name_and_website_are_stored_as_plain_text(maker) -> None:  # type: ignore[no-untyped-def]
    name = 'Zone\'); DROP TABLE low_emission_zones;-- "x" \\ %s'
    site = "https://z.example/?a='); DROP TABLE lez_area_fetches;--"
    source = FakeZoneSource([_zone("relation/1", [SQUARE], name=name, website=site)])
    hits = await lez.check_leg(maker, source, [(2.2, 41.2), (2.8, 41.8)])
    assert hits is not None
    assert (hits[0].name, hits[0].website) == (name, site)
    async with maker() as s:
        assert len((await s.execute(select(LowEmissionZone))).scalars().all()) == 1
        assert len((await s.execute(select(LezAreaFetch))).scalars().all()) == 1


def test_non_finite_and_out_of_range_points_are_dropped_from_cells() -> None:
    nan, inf = float("nan"), float("inf")
    assert lez.cells_for_line([(nan, 1.0), (inf, 2.0), (1e12, 5.0)]) == []
    assert lez.cells_for_line([(2.5, 41.5), (nan, 3.0), (-inf, 0.0)]) == [(2, 41)]
    assert lez.cells_for_line([(0.5, 0.5), (1e9, 0.5)]) == [(0, 0)]


async def test_degenerate_and_invalid_lines_do_not_raise(maker) -> None:  # type: ignore[no-untyped-def]
    source = FakeZoneSource([_zone("relation/1", [SQUARE])])
    inside = (2.5, 41.5)
    hits = await lez.check_leg(maker, source, [inside, inside, inside])
    assert hits is not None
    assert [h.osm_ref for h in hits] == ["relation/1"]
    outside = await lez.check_leg(maker, source, [(2.95, 41.95)] * 2)
    assert outside == []
    nan = float("nan")
    assert await lez.check_leg(maker, source, [(nan, 1.0), (1e9, 1.0)]) == []
    assert await lez.check_leg(maker, source, []) == []


async def _age(maker: async_sessionmaker[AsyncSession], days: int) -> None:
    old = dt.datetime.now(dt.UTC) - dt.timedelta(days=days)
    async with maker() as s, s.begin():
        await s.execute(update(LezAreaFetch).values(fetched_at=old))
        await s.execute(update(LowEmissionZone).values(fetched_at=old))


async def _zone_count(maker: async_sessionmaker[AsyncSession]) -> int:
    async with maker() as s:
        return len((await s.execute(select(LowEmissionZone))).scalars().all())


async def test_refresh_removes_a_zone_the_cell_no_longer_returns(maker) -> None:  # type: ignore[no-untyped-def]
    line = [(2.2, 41.2), (2.8, 41.8)]
    await lez.check_leg(maker, FakeZoneSource([_zone("relation/1", [SQUARE])]), line)
    await _age(maker, 40)
    assert await lez.check_leg(maker, FakeZoneSource([]), line) == []
    assert await _zone_count(maker) == 0


async def test_zone_returned_by_a_neighbouring_cell_is_kept(maker) -> None:  # type: ignore[no-untyped-def]
    wide: Pts = [(2.5, 41.2), (3.5, 41.2), (3.5, 41.8), (2.5, 41.8), (2.5, 41.2)]
    zone = _zone("relation/1", [wide])
    left, right = [(2.6, 41.5), (2.7, 41.5)], [(3.3, 41.5), (3.4, 41.5)]
    await lez.check_leg(maker, FakeZoneSource([zone]), left)
    await lez.check_leg(maker, FakeZoneSource([zone]), right)
    await _age(maker, 40)
    recent = dt.datetime.now(dt.UTC) - dt.timedelta(days=5)
    async with maker() as s, s.begin():  # the right cell refreshed lately and returned the zone
        await s.execute(
            update(LezAreaFetch).where(LezAreaFetch.cell == "3:41").values(fetched_at=recent)
        )
        await s.execute(update(LowEmissionZone).values(fetched_at=recent))
    # cell 2:41 refreshes and does not return the zone
    assert await lez.check_leg(maker, FakeZoneSource([]), left) is not None
    assert await _zone_count(maker) == 1


async def test_failed_refresh_removes_nothing(maker) -> None:  # type: ignore[no-untyped-def]
    line = [(2.2, 41.2), (2.8, 41.8)]
    await lez.check_leg(maker, FakeZoneSource([_zone("relation/1", [SQUARE])]), line)
    await _age(maker, 40)
    broken = FakeZoneSource()
    broken.error = PoiTimeoutError("t")
    assert await lez.check_leg(maker, broken, line) is None
    assert await _zone_count(maker) == 1


async def test_refresh_after_a_failed_refresh_still_removes_a_gone_zone(maker) -> None:  # type: ignore[no-untyped-def]
    line = [(2.2, 41.2), (2.8, 41.8)]
    await lez.check_leg(maker, FakeZoneSource([_zone("relation/1", [SQUARE])]), line)
    await _age(maker, 40)
    broken = FakeZoneSource()
    broken.error = PoiTimeoutError("t")
    assert await lez.check_leg(maker, broken, line) is None
    async with maker() as s, s.begin():  # the failure backoff has passed
        await s.execute(
            update(LezAreaFetch)
            .where(LezAreaFetch.cell != "2:41")
            .values(fetched_at=dt.datetime.now(dt.UTC) - dt.timedelta(hours=2))
        )
    assert await lez.check_leg(maker, FakeZoneSource([]), line) == []
    assert await _zone_count(maker) == 0
    async with maker() as s:
        rows = (await s.execute(select(LezAreaFetch))).scalars().all()
    assert [(r.cell, r.failed) for r in rows] == [("2:41", False)]


async def test_failed_refresh_of_an_aged_cell_backs_off_for_an_hour(maker) -> None:  # type: ignore[no-untyped-def]
    line = [(2.2, 41.2), (2.8, 41.8)]
    await lez.check_leg(maker, FakeZoneSource([_zone("relation/1", [SQUARE])]), line)
    await _age(maker, 40)
    async with maker() as s:
        before = (
            await s.execute(select(LezAreaFetch.fetched_at).where(LezAreaFetch.cell == "2:41"))
        ).scalar_one()
    broken = FakeZoneSource()
    broken.error = PoiTimeoutError("t")
    assert await lez.check_leg(maker, broken, line) is None
    again = FakeZoneSource([])
    assert await lez.check_leg(maker, again, line) is None
    assert again.calls == []
    assert await _zone_count(maker) == 1
    async with maker() as s:
        after = (
            await s.execute(select(LezAreaFetch.fetched_at).where(LezAreaFetch.cell == "2:41"))
        ).scalar_one()
    assert after == before


async def test_zone_only_touching_the_refreshed_cells_edge_is_kept(maker) -> None:  # type: ignore[no-untyped-def]
    east: Pts = [(3.0, 41.2), (3.5, 41.2), (3.5, 41.8), (3.0, 41.8), (3.0, 41.2)]
    zone = _zone("relation/1", [east])
    left = [(2.6, 41.5), (2.7, 41.5)]
    await lez.check_leg(maker, FakeZoneSource([zone]), left)  # cell 2:41 stored it once
    await _age(maker, 40)
    # cell 2:41 refreshes and does not return the zone, which only touches its east edge
    assert await lez.check_leg(maker, FakeZoneSource([]), left) == []
    assert await _zone_count(maker) == 1
