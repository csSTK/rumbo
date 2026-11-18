"""EV charging suggestions for a drive leg longer than the vehicle's range.

Pure geometry (lengths, target points, distance to the line) plus `suggest_chargers`, which looks
for chargers around each target through the shared POI search (`find_pois`: cached, one write
batch, `PoiError` before anything is stored).
"""

import math

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.pois import LonLat, PoiCategory, PoiResult, PoiSource
from rumbo.pois.schemas import ChargerOut, ChargingTargetOut
from rumbo.pois.service import PoiCache, find_pois

EARTH_RADIUS_M = 6_371_000
RANGE_SAFETY = 0.8  # plan to charge after 80% of the stated range
MAX_CHARGERS_PER_TARGET = 5
MAX_TARGETS = 8  # bounds provider calls per request (very long legs, tiny ranges)


class ChargerInputError(Exception):
    """The provider rejected the arguments of a target search (point or radius): bad input.
    Other ValueErrors are bugs and are not wrapped."""


def _haversine_m(a: LonLat, b: LonLat) -> float:
    lon1, lat1, lon2, lat2 = map(math.radians, (a[0], a[1], b[0], b[1]))
    h = (
        math.sin((lat2 - lat1) / 2) ** 2
        + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    )
    return 2 * EARTH_RADIUS_M * math.asin(math.sqrt(h))


def polyline_length_m(line: list[LonLat]) -> float:
    return sum(_haversine_m(a, b) for a, b in zip(line, line[1:], strict=False))


def point_along(line: list[LonLat], distance_m: float) -> LonLat:
    """The point `distance_m` along the polyline, clamped to its ends."""
    if distance_m <= 0:
        return line[0]
    left = distance_m
    for a, b in zip(line, line[1:], strict=False):
        seg = _haversine_m(a, b)
        if seg > 0 and left <= seg:
            f = left / seg
            return (a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f)
        left -= seg
    return line[-1]


def target_distances_m(total_m: float, range_m: float) -> list[float]:
    """Distances along the leg at which to charge: every 80% of the range while the leg goes on,
    at most `MAX_TARGETS` (the first ones)."""
    step = range_m * RANGE_SAFETY
    if step <= 0 or total_m <= range_m:
        return []
    out: list[float] = []
    d = step
    while d < total_m and len(out) < MAX_TARGETS:
        out.append(d)
        d += step
    return out


def distance_to_line_m(point: LonLat, line: list[LonLat]) -> float:
    """Shortest distance from `point` to the polyline (local flat projection per segment)."""
    cos_lat = math.cos(math.radians(point[1]))

    def xy(p: LonLat) -> tuple[float, float]:
        return (
            math.radians(p[0] - point[0]) * cos_lat * EARTH_RADIUS_M,
            math.radians(p[1] - point[1]) * EARTH_RADIUS_M,
        )

    best = math.inf
    for a, b in zip(line, line[1:], strict=False):
        (ax, ay), (bx, by) = xy(a), xy(b)
        dx, dy = bx - ax, by - ay
        length2 = dx * dx + dy * dy
        t = 0.0 if length2 == 0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / length2))
        best = min(best, math.hypot(ax + t * dx, ay + t * dy))
    return best


async def suggest_chargers(
    db: AsyncSession,
    source: PoiSource,
    cache: PoiCache,
    line: list[LonLat],
    range_km: int,
    radius_m: int,
) -> list[ChargingTargetOut]:
    """Chargers around each target point, nearest to the route first (a proxy for the detour).

    Raises `PoiError` when the provider fails; nothing is committed here."""
    targets: list[ChargingTargetOut] = []
    seen: set[object] = set()
    for distance in target_distances_m(polyline_length_m(line), range_km * 1000):
        lon, lat = point_along(line, distance)
        # Same rounding and cache key as /places/nearby, so both share entries.
        point: LonLat = (round(lon, 2), round(lat, 2))

        async def search(
            src: PoiSource, cats: list[PoiCategory], limit: int, _p: LonLat = point
        ) -> list[PoiResult]:
            try:
                return await src.search_around(_p, radius_m, cats, limit)
            except ValueError as exc:
                # Only the adapter's own argument checks reach here as ValueError.
                raise ChargerInputError(str(exc)) from exc

        pois = await find_pois(
            db,
            source,
            cache,
            [PoiCategory.CHARGING],
            cache_key=("around", point, radius_m),
            search=search,
        )
        ranked = sorted(
            (
                (distance_to_line_m((p.longitude, p.latitude), line), p)
                for p in pois
                if p.id not in seen
            ),
            key=lambda item: item[0],
        )[:MAX_CHARGERS_PER_TARGET]
        seen.update(p.id for _, p in ranked)
        targets.append(
            ChargingTargetOut(
                distance_km=round(distance / 1000, 1),
                longitude=lon,
                latitude=lat,
                chargers=[
                    ChargerOut(**p.model_dump(), distance_from_route_m=round(d)) for d, p in ranked
                ],
            )
        )
    return targets
