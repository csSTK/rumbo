import math

import pytest

from rumbo.common.geo import EARTH_RADIUS_M
from rumbo.integrations.routing.base import LonLat
from rumbo.integrations.routing.simplify import simplify_line

_ORIGIN_LON = 10.0
_OFFSET_M = 50.0


def _line_with_offset_point(lat0: float) -> list[LonLat]:
    """Start, a middle point 50 m off the straight start-end segment, end.

    The geometry is built in metres with an equirectangular projection at lat0
    (x = lon * cos(lat) * R, y = lat * R), so the middle point is exactly 50 m
    from the segment in real distance, regardless of latitude.
    """
    cos_lat0 = math.cos(math.radians(lat0))

    def to_lonlat(x: float, y: float) -> LonLat:
        return (
            _ORIGIN_LON + math.degrees(x / (EARTH_RADIUS_M * cos_lat0)),
            lat0 + math.degrees(y / EARTH_RADIUS_M),
        )

    # North-south segment from (0, 0) to (0, 5000) m, so the 50 m offset is purely
    # east-west. A longitude-scale error (missing cos(lat)) inflates that offset by
    # 1/cos(lat), which is what makes the high-latitude case sensitive to the fix.
    return [
        to_lonlat(0.0, 0.0),
        to_lonlat(_OFFSET_M, 2500.0),
        to_lonlat(0.0, 5000.0),
    ]


@pytest.mark.parametrize("lat0", [5.0, 65.0], ids=["low-latitude", "high-latitude"])
def test_point_50m_off_line_is_kept_at_10m_and_dropped_at_100m(lat0: float) -> None:
    line = _line_with_offset_point(lat0)
    start, middle, end = line

    assert simplify_line(line, tolerance_m=10) == [start, middle, end]
    assert simplify_line(line, tolerance_m=100) == [start, end]


def _peeling_curve(n: int) -> list[LonLat]:
    """Zigzag with growing amplitude: most splits peel few points, so Douglas-Peucker is
    quadratic (about n^2 / 2 distance evaluations) without a bound."""
    cos_lat = math.cos(math.radians(50.0))

    def to_lonlat(x: float, y: float) -> LonLat:
        return (
            _ORIGIN_LON + math.degrees(x / (EARTH_RADIUS_M * cos_lat)),
            50.0 + math.degrees(y / EARTH_RADIUS_M),
        )

    return [to_lonlat(i * 10.0, (50.0 if i % 2 else 0.0) * (1 + i / n)) for i in range(n)]


def _count_evals(monkeypatch: pytest.MonkeyPatch, points: list[LonLat], **kwargs: int) -> int:
    from rumbo.integrations.routing import simplify as mod

    calls = 0
    real = mod._distance_to_segment

    def counting(*args: tuple[float, float]) -> float:
        nonlocal calls
        calls += 1
        return real(*args)

    monkeypatch.setattr(mod, "_distance_to_segment", counting)
    simplify_line(points, 1.0, **kwargs)
    return calls


def test_crafted_worst_case_stays_within_work_bound(monkeypatch: pytest.MonkeyPatch) -> None:
    n = 1500
    pts = _peeling_curve(n)
    assert (
        _count_evals(monkeypatch, pts, max_evals_per_point=10**9) > 100 * n
    )  # unbounded is quadratic
    assert _count_evals(monkeypatch, pts) <= 101 * n  # budget plus one last segment


def test_normal_track_result_unchanged_by_bound() -> None:
    pts = [(10.0 + i * 1e-4, 50.0 + math.sin(i / 50) * 1e-2) for i in range(5000)]
    assert simplify_line(pts, 5.0) == simplify_line(pts, 5.0, max_evals_per_point=10**9)
