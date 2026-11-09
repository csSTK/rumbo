"""Type-specific `Booking.details`, one strict Pydantic model per booking type."""

from datetime import time
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

Short = Field(default=None, max_length=100)
Long = Field(default=None, max_length=300)


class _Details(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, strict=True)


class AccommodationDetails(_Details):
    check_in_time: time | None = Field(default=None, strict=False)
    room: str | None = Short
    address: str | None = Long


class CampsiteDetails(_Details):
    pitch: str | None = Short


class FlightDetails(_Details):
    flight_number: str = Field(min_length=1, max_length=20)
    seat: str | None = Short
    terminal: str | None = Short
    gate: str | None = Short


class TrainDetails(_Details):
    train_number: str | None = Short
    carriage: str | None = Short
    seat: str | None = Short
    platform: str | None = Short


class BusDetails(_Details):
    line: str | None = Short
    seat: str | None = Short
    platform: str | None = Short


class FerryDetails(_Details):
    vessel: str | None = Short
    cabin: str | None = Short
    vehicle_plate: str | None = Field(default=None, max_length=20)


class CarRentalDetails(_Details):
    pickup_location: str | None = Long
    return_location: str | None = Long
    vehicle_class: str | None = Short


class ActivityDetails(_Details):
    participants: int | None = Field(default=None, ge=1, le=1000)
    meeting_point: str | None = Long


class OtherDetails(_Details):
    note: str | None = Field(default=None, max_length=1000)


DETAILS_MODELS: dict[str, type[_Details]] = {
    "accommodation": AccommodationDetails,
    "campsite": CampsiteDetails,
    "flight": FlightDetails,
    "train": TrainDetails,
    "bus": BusDetails,
    "ferry": FerryDetails,
    "car_rental": CarRentalDetails,
    "activity": ActivityDetails,
    "other": OtherDetails,
}


def validate_details(booking_type: str, details: dict[str, Any]) -> dict[str, Any]:
    """Validate `details` against the model for `booking_type`; return the JSON-safe dict to store.

    Raises `pydantic.ValidationError` for invalid details and `ValueError` for an unknown type.
    """
    model = DETAILS_MODELS.get(booking_type)
    if model is None:
        raise ValueError(f"unknown booking type: {booking_type!r}")
    return model.model_validate(details).model_dump(mode="json", exclude_unset=True)
