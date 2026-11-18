from rumbo.pois.service import bbox_span_km, explore_bbox


def test_explore_bbox_keeps_a_city_sized_box() -> None:
    box = (-9.2, 38.7, -9.0, 38.8)
    assert explore_bbox(box) == box


def test_explore_bbox_falls_back_to_point_for_antimeridian_box() -> None:
    assert explore_bbox((179.9, -17.0, -179.9, -16.9)) is None


def test_bbox_span_wraps_across_the_antimeridian() -> None:
    width, _ = bbox_span_km((179.5, 0.0, -179.5, 1.0))
    assert 105 < width < 117  # one degree at the equator, not 359
