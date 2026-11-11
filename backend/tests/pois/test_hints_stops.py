from rumbo.pois import hints


def test_day_stops_is_a_public_helper_of_the_hints_module() -> None:
    assert callable(getattr(hints, "day_stops", None))
    assert not hasattr(hints, "_stops")
