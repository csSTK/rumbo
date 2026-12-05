import math

from rumbo.common.geo import haversine_m


def test_zero_distance_for_the_same_point() -> None:
    assert haversine_m((13.4, 52.5), (13.4, 52.5)) == 0


def test_one_degree_of_longitude_on_the_equator_is_about_111_km() -> None:
    # 2 * pi * R / 360 with R = 6_371_000 m
    assert math.isclose(haversine_m((0.0, 0.0), (1.0, 0.0)), 111_194.9, rel_tol=1e-6)


def test_distance_is_symmetric() -> None:
    a = (2.3522, 48.8566)  # Paris (lon, lat)
    b = (13.4050, 52.5200)  # Berlin (lon, lat)
    assert haversine_m(a, b) == haversine_m(b, a)


def test_paris_to_berlin_is_about_878_km() -> None:
    a = (2.3522, 48.8566)
    b = (13.4050, 52.5200)
    assert math.isclose(haversine_m(a, b), 877_500, rel_tol=0.01)
