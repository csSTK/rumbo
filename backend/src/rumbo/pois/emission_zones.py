"""Low-emission zones: fetch per 1-degree cell, store as polygons, intersect a leg line.

`ensure_zones` makes sure every cell a line crosses was fetched recently (one Overpass call per
missing cell, never inside a DB transaction), `zones_for_line` asks PostGIS which stored zones
the line touches and `check_leg` combines both. A failed cell is a negative cache entry
(`lez_area_fetches.failed`; for a cell fetched before, a marker row `f<cell>`, so its last success
time survives) and makes the answer unknown (None). Polygons are assembled in PostGIS from the
raw OSM member lines. Logs carry `osm_ref` only, never geometry.
"""

import datetime as dt
import logging
import math
import uuid
from collections.abc import Sequence
from dataclasses import dataclass

from sqlalchemy import delete, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import DBAPIError, SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from rumbo.integrations.country import UNKNOWN_COUNTRY, country_for_point, normalize_country
from rumbo.integrations.pois.base import EmissionZoneResult, EmissionZoneSource, LonLat, PoiError
from rumbo.pois.models import LezAreaFetch, LowEmissionZone

logger = logging.getLogger(__name__)

MAX_LEZ_CELLS = 40
REFRESH_AFTER = dt.timedelta(days=30)
FAILURE_BACKOFF = dt.timedelta(hours=1)

type Cell = tuple[int, int]  # (lon, lat) of the south-west corner


@dataclass(frozen=True)
class ZoneHit:
    osm_ref: str
    name: str | None
    country_code: str
    website: str | None


def cell_key(cell: Cell) -> str:
    return f"{cell[0]}:{cell[1]}"


def _failure_key(cell: Cell) -> str:
    """Ledger key of the failure marker of a cell that was fetched successfully before. A failed
    refresh writes this row instead of touching the cell's own row, so the last successful fetch
    time that `_drop_gone_zones` needs survives the failure."""
    return f"f{cell_key(cell)}"


def _cell_bbox(cell: Cell) -> tuple[float, float, float, float]:
    return (float(cell[0]), float(cell[1]), float(cell[0] + 1), float(cell[1] + 1))


def _clean(line: Sequence[LonLat]) -> list[LonLat]:
    """Drop non-finite and out-of-range points and consecutive repeats."""
    out: list[LonLat] = []
    for lon, lat in line:
        if not (math.isfinite(lon) and math.isfinite(lat)):
            continue
        if not (-180 <= lon <= 180 and -90 <= lat <= 90):
            continue
        if not out or out[-1] != (lon, lat):
            out.append((lon, lat))
    return out


def cells_for_line(line: Sequence[LonLat]) -> list[Cell]:
    """The 1-degree grid cells a polyline passes through, in order of first visit."""
    line = _clean(line)
    cells: dict[Cell, None] = {}
    if not line:
        return []
    for lon, lat in line[:1]:
        cells[(math.floor(lon), math.floor(lat))] = None
    for (x1, y1), (x2, y2) in zip(line, line[1:], strict=False):
        ts = {0.0, 1.0}
        for a, b in ((x1, x2), (y1, y2)):
            if a != b:
                low, high = sorted((a, b))
                for k in range(math.floor(low) + 1, math.ceil(high)):
                    ts.add((k - a) / (b - a))
        ordered = sorted(ts)
        for t0, t1 in zip(ordered, ordered[1:], strict=False):
            tm = (t0 + t1) / 2
            cells[(math.floor(x1 + (x2 - x1) * tm), math.floor(y1 + (y2 - y1) * tm))] = None
        cells[(math.floor(x2), math.floor(y2))] = None
    return list(cells)


def _linestring_wkt(points: Sequence[LonLat]) -> str:
    return "LINESTRING(" + ", ".join(f"{float(x)!r} {float(y)!r}" for x, y in points) + ")"


_ASSEMBLE = text(
    """
    WITH o AS (
        SELECT ST_BuildArea(ST_Collect(ST_GeomFromText(l, 4326))) AS g
        FROM unnest(CAST(:outer AS text[])) AS l
    ), i AS (
        SELECT ST_BuildArea(ST_Collect(ST_GeomFromText(l, 4326))) AS g
        FROM unnest(CAST(:inner AS text[])) AS l
    ), r AS (
        SELECT ST_Multi(ST_CollectionExtract(ST_MakeValid(
            CASE WHEN i.g IS NULL THEN o.g ELSE ST_Difference(o.g, i.g) END), 3)) AS g
        FROM o, i
    )
    SELECT encode(ST_AsEWKB(g), 'hex') AS hex,
           ST_X(ST_PointOnSurface(g)) AS lon, ST_Y(ST_PointOnSurface(g)) AS lat
    FROM r
    WHERE g IS NOT NULL AND NOT ST_IsEmpty(g) AND ST_IsValid(g)
    """
)

_UPSERT_ZONE = text(
    """
    INSERT INTO low_emission_zones
        (id, osm_ref, kind, name, country_code, website, geom, fetched_at)
    VALUES (:id, :osm_ref, :kind, :name, :country_code, :website,
            CAST(ST_GeomFromEWKB(decode(:hex, 'hex')) AS geography), :fetched_at)
    ON CONFLICT ON CONSTRAINT uq_low_emission_zones_osm_ref DO UPDATE SET
        kind = EXCLUDED.kind, name = EXCLUDED.name, country_code = EXCLUDED.country_code,
        website = EXCLUDED.website, geom = EXCLUDED.geom, fetched_at = EXCLUDED.fetched_at
    """
)


def _ring_lines(zone: EmissionZoneResult, role: str) -> list[str]:
    lines = []
    for ring in zone.rings:
        points = _clean(ring.points)
        if ring.role == role and len(points) >= 2:
            lines.append(_linestring_wkt(points))
    return lines


async def _store_zone(session: AsyncSession, zone: EmissionZoneResult, now: dt.datetime) -> None:
    params = {"outer": _ring_lines(zone, "outer"), "inner": _ring_lines(zone, "inner")}
    row = None
    try:
        async with session.begin_nested():
            row = (await session.execute(_ASSEMBLE, params)).first()
    except DBAPIError:  # the geometry itself is unusable; other errors propagate
        row = None
    if row is None:
        logger.warning("skipping emission zone with unusable geometry: %s", zone.osm_ref)
        return
    country = country_for_point(row.lon, row.lat)
    if country is None or country == UNKNOWN_COUNTRY:
        country = normalize_country(zone.tags_country) or UNKNOWN_COUNTRY
    await session.execute(
        _UPSERT_ZONE,
        {
            "id": uuid.uuid4(),
            "osm_ref": zone.osm_ref,
            "kind": zone.kind,
            "name": zone.name,
            "country_code": country,
            "website": zone.website,
            "hex": row.hex,
            "fetched_at": now,
        },
    )


async def _mark_cell(session: AsyncSession, key: str, now: dt.datetime, *, failed: bool) -> None:
    stmt = insert(LezAreaFetch).values(cell=key, fetched_at=now, failed=failed)
    await session.execute(
        stmt.on_conflict_do_update(
            index_elements=[LezAreaFetch.cell],
            set_={"fetched_at": stmt.excluded.fetched_at, "failed": stmt.excluded.failed},
        )
    )


_DROP_GONE = text(
    """
    DELETE FROM low_emission_zones
    WHERE fetched_at <= :seen_before
      AND ST_Relate(CAST(geom AS geometry), ST_MakeEnvelope(:x1, :y1, :x2, :y2, 4326), 'T********')
    """
)


def _failure_key_for(entry: LezAreaFetch | None, cell: Cell) -> str:
    """Where a failure is recorded: a marker row when the cell has a successful fetch to keep,
    else the cell's own row."""
    return _failure_key(cell) if entry is not None and not entry.failed else cell_key(cell)


async def _drop_gone_zones(
    session: AsyncSession, cell: Cell, previous_fetch: dt.datetime | None
) -> None:
    """After a successful refresh, remove the zones of this cell that nobody has returned since
    the cell's previous successful fetch (abolished or retagged). A zone a neighbouring cell
    returned later has a newer `fetched_at` and stays; one this fetch returned was just stamped.
    Only zones whose interior meets the cell count: one that merely touches the cell edge belongs
    to the neighbour and may be missing from this cell's answer."""
    if previous_fetch is None:
        return
    x1, y1, x2, y2 = _cell_bbox(cell)
    await session.execute(
        _DROP_GONE, {"seen_before": previous_fetch, "x1": x1, "y1": y1, "x2": x2, "y2": y2}
    )


async def ensure_zones(
    session_maker: async_sessionmaker[AsyncSession],
    source: EmissionZoneSource,
    line: Sequence[LonLat],
) -> bool:
    """Fetch the zones of every cell the line crosses that is not cached. True when every cell
    is known; False when a cell failed (now or within the last hour) or the line crosses more
    than `MAX_LEZ_CELLS` cells (the rest is not looked at)."""
    cells = cells_for_line(line)
    complete = len(cells) <= MAX_LEZ_CELLS
    cells = cells[:MAX_LEZ_CELLS]
    if not cells:
        return True
    now = dt.datetime.now(dt.UTC)
    async with session_maker() as session:
        rows = (
            await session.execute(
                select(LezAreaFetch).where(
                    LezAreaFetch.cell.in_(
                        [cell_key(c) for c in cells] + [_failure_key(c) for c in cells]
                    )
                )
            )
        ).scalars()
        ledger = {r.cell: r for r in rows}
    todo: list[Cell] = []
    previous: dict[Cell, dt.datetime | None] = {}
    for cell in cells:
        entry = ledger.get(cell_key(cell))
        marker = ledger.get(_failure_key(cell))
        if entry is not None and not entry.failed and now - entry.fetched_at < REFRESH_AFTER:
            continue
        # missing, stale or failed: fetch again unless a failure is still backing off
        failed_at = marker.fetched_at if marker is not None else None
        if entry is not None and entry.failed:
            failed_at = entry.fetched_at
        if failed_at is not None and now - failed_at < FAILURE_BACKOFF:
            complete = False
        else:
            todo.append(cell)
    for cell in todo:
        entry = ledger.get(cell_key(cell))
        previous[cell] = entry.fetched_at if entry is not None and not entry.failed else None
        try:
            zones = await source.search_emission_zones(_cell_bbox(cell))
        except (PoiError, ValueError) as exc:
            logger.warning(
                "emission zone fetch failed for cell %s: %s", cell_key(cell), type(exc).__name__
            )
            complete = False
            async with session_maker() as session, session.begin():
                await _mark_cell(
                    session, _failure_key_for(entry, cell), dt.datetime.now(dt.UTC), failed=True
                )
            continue
        stamp = dt.datetime.now(dt.UTC)
        try:
            async with session_maker() as session, session.begin():
                for zone in zones:
                    await _store_zone(session, zone, stamp)
                await _drop_gone_zones(session, cell, previous[cell])
                await _mark_cell(session, cell_key(cell), stamp, failed=False)
                await session.execute(
                    delete(LezAreaFetch).where(LezAreaFetch.cell == _failure_key(cell))
                )
        except SQLAlchemyError:
            logger.warning("storing emission zones failed for cell %s", cell_key(cell))
            complete = False
            try:
                async with session_maker() as session, session.begin():
                    await _mark_cell(session, _failure_key_for(entry, cell), stamp, failed=True)
            except SQLAlchemyError:
                pass
    return complete


async def zones_for_line(session: AsyncSession, line: Sequence[LonLat]) -> list[ZoneHit]:
    """Stored zones the line intersects, sorted by country then name, one hit per osm_ref."""
    points = _clean(line)
    if not points:
        return []
    wkt = (
        _linestring_wkt(points) if len(points) > 1 else f"POINT({points[0][0]!r} {points[0][1]!r})"
    )
    rows = (
        await session.execute(
            select(
                LowEmissionZone.osm_ref,
                LowEmissionZone.name,
                LowEmissionZone.country_code,
                LowEmissionZone.website,
            ).where(
                text("ST_Intersects(low_emission_zones.geom, ST_GeogFromText(:line))").bindparams(
                    line=wkt
                )
            )
        )
    ).all()
    hits = {r.osm_ref: ZoneHit(r.osm_ref, r.name, r.country_code, r.website) for r in rows}
    return sorted(hits.values(), key=lambda h: (h.country_code, h.name or "", h.osm_ref))


async def check_leg(
    session_maker: async_sessionmaker[AsyncSession],
    source: EmissionZoneSource,
    line: Sequence[LonLat],
) -> list[ZoneHit] | None:
    """The zones a leg crosses, or None when any needed cell is unknown (failed fetch)."""
    if not await ensure_zones(session_maker, source, line):
        return None
    async with session_maker() as session:
        return await zones_for_line(session, line)
