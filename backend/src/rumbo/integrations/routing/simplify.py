import math

from rumbo.common.geo import EARTH_RADIUS_M
from rumbo.integrations.routing.base import LonLat

# Distance evaluations allowed per input point. Douglas-Peucker is O(n log n) on real tracks but
# O(n^2) on crafted ones (each split peels one point); real tracks need ~15 per point.
_MAX_EVALS_PER_POINT = 100


def simplify_line(
    points: list[LonLat], tolerance_m: float, max_evals_per_point: int = _MAX_EVALS_PER_POINT
) -> list[LonLat]:
    """Douglas-Peucker; keeps the first and last point. Iterative (long routes, no recursion).

    Work is bounded by `max_evals_per_point * len(points)` distance evaluations; when a crafted
    input exhausts it, the remaining segments stay unsplit (coarser, still input points)."""
    n = len(points)
    if n <= 2:
        return list(points)
    lat0 = math.radians(sum(p[1] for p in points) / n)
    xy = [
        (
            math.radians(lon) * math.cos(lat0) * EARTH_RADIUS_M,
            math.radians(lat) * EARTH_RADIUS_M,
        )
        for lon, lat in points
    ]
    keep = [False] * n
    keep[0] = keep[-1] = True
    stack = [(0, n - 1)]
    budget = max_evals_per_point * n
    while stack and budget > 0:
        first, last = stack.pop()
        budget -= last - first - 1
        far_index, far_dist = -1, tolerance_m
        for i in range(first + 1, last):
            d = _distance_to_segment(xy[i], xy[first], xy[last])
            if d > far_dist:
                far_index, far_dist = i, d
        if far_index != -1:
            keep[far_index] = True
            stack.append((first, far_index))
            stack.append((far_index, last))
    return [p for p, k in zip(points, keep, strict=True) if k]


def _distance_to_segment(
    p: tuple[float, float], a: tuple[float, float], b: tuple[float, float]
) -> float:
    dx, dy = b[0] - a[0], b[1] - a[1]
    length_sq = dx * dx + dy * dy
    if length_sq == 0:
        return math.hypot(p[0] - a[0], p[1] - a[1])
    t = max(0.0, min(1.0, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / length_sq))
    return math.hypot(p[0] - (a[0] + t * dx), p[1] - (a[1] + t * dy))
