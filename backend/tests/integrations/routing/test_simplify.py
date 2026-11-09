import math

import pytest

from rumbo.integrations.routing.base import LonLat
from rumbo.integrations.routing.simplify import simplify_line

_EARTH_RADIUS_M = 6_371_000.0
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
            _ORIGIN_LON + math.degrees(x / (_EARTH_RADIUS_M * cos_lat0)),
            lat0 + math.degrees(y / _EARTH_RADIUS_M),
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
