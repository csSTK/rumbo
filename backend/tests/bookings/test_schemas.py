import pytest
from pydantic import ValidationError

from rumbo.bookings.models import BOOKING_TYPES
from rumbo.bookings.schemas import DETAILS_MODELS, validate_details

VALID = {
    "accommodation": {"check_in_time": "15:00", "room": "12B", "address": "Rua 1, Lisboa"},
    "campsite": {"pitch": "A7"},
    "flight": {"flight_number": "LH1234", "seat": "12A", "terminal": "2", "gate": "B4"},
    "train": {"train_number": "ICE 578", "carriage": "5", "seat": "61", "platform": "7"},
    "bus": {"line": "N1", "seat": "3"},
    "ferry": {"vessel": "Ro-Ro", "cabin": "C12", "vehicle_plate": "B-AB 123"},
    "car_rental": {
        "pickup_location": "Airport",
        "return_location": "Downtown",
        "vehicle_class": "compact",
    },
    "activity": {"participants": 2, "meeting_point": "Plaza"},
    "other": {"note": "anything"},
}


def test_every_type_has_a_details_model() -> None:
    assert set(DETAILS_MODELS) == set(BOOKING_TYPES)
    assert set(VALID) == set(BOOKING_TYPES)


@pytest.mark.parametrize("booking_type", BOOKING_TYPES)
def test_valid_details_roundtrip(booking_type: str) -> None:
    result = validate_details(booking_type, VALID[booking_type])
    assert set(result) == set(VALID[booking_type])


@pytest.mark.parametrize("booking_type", BOOKING_TYPES)
def test_empty_details_are_allowed_except_flight(booking_type: str) -> None:
    if booking_type == "flight":
        with pytest.raises(ValidationError):
            validate_details(booking_type, {})
    else:
        assert validate_details(booking_type, {}) == {}


@pytest.mark.parametrize("booking_type", BOOKING_TYPES)
def test_extra_fields_rejected(booking_type: str) -> None:
    data = {**VALID[booking_type], "bogus": "x"}
    with pytest.raises(ValidationError):
        validate_details(booking_type, data)


def test_fields_of_another_type_rejected() -> None:
    with pytest.raises(ValidationError):
        validate_details("train", {"flight_number": "LH1"})
    with pytest.raises(ValidationError):
        validate_details("campsite", VALID["flight"])


def test_unknown_type_rejected() -> None:
    with pytest.raises(ValueError):
        validate_details("spaceship", {})


def test_max_lengths_and_types() -> None:
    with pytest.raises(ValidationError):
        validate_details("flight", {"flight_number": "X" * 100})
    with pytest.raises(ValidationError):
        validate_details("accommodation", {"check_in_time": "not a time"})
    with pytest.raises(ValidationError):
        validate_details("activity", {"participants": 0})
    with pytest.raises(ValidationError):
        validate_details("train", {"seat": 5})


def test_excludes_unset_fields_from_output() -> None:
    assert validate_details("train", {"seat": "61"}) == {"seat": "61"}


def test_ferry_route_number_round_trips() -> None:
    result = validate_details("ferry", {"route_number": "Route 7"})
    assert result == {"route_number": "Route 7"}


def test_ferry_route_number_is_short_text() -> None:
    assert validate_details("ferry", {"route_number": "x" * 100}) == {"route_number": "x" * 100}
    with pytest.raises(ValidationError):
        validate_details("ferry", {"route_number": "x" * 101})
    with pytest.raises(ValidationError):
        validate_details("ferry", {"route_number": 7})
