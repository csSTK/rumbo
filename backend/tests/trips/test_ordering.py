"""Shared ordering helpers of the trip services (position parking, insert at a position, errors)."""

from rumbo.trips.ordering import PARK, conflict, insert_at, invalid


def test_park_offset_is_above_any_real_position() -> None:
    assert PARK == 1_000_000


def test_insert_at_none_appends_to_the_end() -> None:
    items = ["a", "b"]
    insert_at(items, "c", None)
    assert items == ["a", "b", "c"]


def test_insert_at_places_item_at_position() -> None:
    items = ["a", "b", "c"]
    insert_at(items, "x", 1)
    assert items == ["a", "x", "b", "c"]


def test_insert_at_position_past_the_end_appends() -> None:
    items = ["a"]
    insert_at(items, "x", 5)
    assert items == ["a", "x"]


def test_conflict_is_409_with_message() -> None:
    error = conflict("already here")
    assert error.status_code == 409
    assert error.detail == "already here"


def test_invalid_is_422_with_message() -> None:
    error = invalid("not valid")
    assert error.status_code == 422
    assert error.detail == "not valid"
