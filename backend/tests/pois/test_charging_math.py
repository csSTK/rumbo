import pytest

from rumbo.pois.charging import (
    MAX_TARGETS,
    distance_to_line_m,
    point_along,
    polyline_length_m,
    target_distances_m,
)

# One degree of latitude along a meridian is ~111.2 km.
NORTH = [(-8.0, 38.0), (-8.0, 39.0), (-8.0, 40.0)]


def test_polyline_length_sums_segments() -> None:
    assert polyline_length_m(NORTH) == pytest.approx(2 * 111_195, rel=0.005)
    assert polyline_length_m([(0.0, 0.0)]) == 0


def test_point_along_interpolates_inside_a_segment() -> None:
    lon, lat = point_along(NORTH, 111_195 / 2)
    assert lon == pytest.approx(-8.0)
    assert lat == pytest.approx(38.5, abs=0.01)


def test_point_along_crosses_vertices_and_clamps_to_the_ends() -> None:
    lon, lat = point_along(NORTH, 111_195 * 1.5)
    assert (lon, lat) == (pytest.approx(-8.0), pytest.approx(39.5, abs=0.01))
    assert point_along(NORTH, 0) == (-8.0, 38.0)
    assert point_along(NORTH, 10_000_000) == (-8.0, 40.0)


def test_first_target_is_at_80_percent_of_the_range() -> None:
    assert target_distances_m(total_m=120_000, range_m=100_000) == [80_000]


def test_very_long_legs_get_further_targets_every_80_percent_of_range() -> None:
    assert target_distances_m(total_m=300_000, range_m=100_000) == [80_000, 160_000, 240_000]


def test_no_targets_when_the_leg_is_within_range() -> None:
    assert target_distances_m(total_m=100_000, range_m=100_000) == []
    assert target_distances_m(total_m=50_000, range_m=100_000) == []
    assert target_distances_m(total_m=50_000, range_m=0) == []


def test_distance_to_line_is_perpendicular_inside_and_endpoint_distance_outside() -> None:
    # 0.1 degrees of longitude at lat 39 is ~8.6 km.
    side = distance_to_line_m((-7.9, 39.0), NORTH)
    assert side == pytest.approx(0.1 * 111_195 * 0.777, rel=0.02)
    assert distance_to_line_m((-8.0, 39.5), NORTH) < 1
    beyond = distance_to_line_m((-8.0, 41.0), NORTH)
    assert beyond == pytest.approx(111_195, rel=0.01)


def test_targets_are_capped_keeping_the_first_ones() -> None:
    out = target_distances_m(total_m=500_000, range_m=1_000)
    assert len(out) == MAX_TARGETS
    assert out[0] == 800 and out[-1] == 800 * MAX_TARGETS
