"""Type-specific `Booking.details`, one strict Pydantic model per booking type."""

import uuid
from datetime import datetime, time
from typing import TYPE_CHECKING, Annotated, Any, Literal
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
)

from rumbo.auth.schemas import CurrencyCode

if TYPE_CHECKING:
    from rumbo.bookings.models import Booking

BookingType = Literal[
    "accommodation",
    "campsite",
    "flight",
    "train",
    "bus",
    "ferry",
    "car_rental",
    "activity",
    "other",
]

Short = Field(default=None, max_length=100)
Long = Field(default=None, max_length=300)


class _Details(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, strict=True)


class AccommodationDetails(_Details):
    check_in_time: time | None = Field(default=None, strict=False)
    room: str | None = Short
    address: str | None = Long

    @field_validator("check_in_time")
    @classmethod
    def _naive(cls, value: time | None) -> time | None:
        # Wall-clock time at the property: a UTC offset would be meaningless.
        if value is not None and value.tzinfo is not None:
            raise ValueError("check_in_time must not have a UTC offset")
        return value


class CampsiteDetails(_Details):
    pitch: str | None = Short


class FlightDetails(_Details):
    flight_number: str = Field(min_length=1, max_length=20)
    seat: str | None = Short
    terminal: str | None = Short
    gate: str | None = Short
    note: str | None = Field(default=None, max_length=1000)


class TrainDetails(_Details):
    train_number: str | None = Short
    carriage: str | None = Short
    seat: str | None = Short
    platform: str | None = Short
    note: str | None = Field(default=None, max_length=1000)


class BusDetails(_Details):
    line: str | None = Short
    seat: str | None = Short
    platform: str | None = Short
    note: str | None = Field(default=None, max_length=1000)


class FerryDetails(_Details):
    vessel: str | None = Short
    route_number: str | None = Short
    cabin: str | None = Short
    vehicle_plate: str | None = Field(default=None, max_length=20)
    note: str | None = Field(default=None, max_length=1000)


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


class AssistantFlightDetails(FlightDetails):
    """A flight an assistant proposal creates with estimated times: no number is known. Used
    only by `add_booking(assistant=True)`; REST, sync and imports keep the strict model."""

    flight_number: str | None = Field(default=None, min_length=1, max_length=20)  # type: ignore[assignment]


def validate_details(
    booking_type: str, details: dict[str, Any], *, assistant: bool = False
) -> dict[str, Any]:
    """Validate `details` against the model for `booking_type`; return the JSON-safe dict to store.

    Raises `pydantic.ValidationError` for invalid details and `ValueError` for an unknown type.
    """
    model = DETAILS_MODELS.get(booking_type)
    if assistant and booking_type == "flight":
        model = AssistantFlightDetails
    if model is None:
        raise ValueError(f"unknown booking type: {booking_type!r}")
    return model.model_validate(details).model_dump(mode="json", exclude_unset=True)


def _aware(value: datetime | None) -> datetime | None:
    if value is not None and value.tzinfo is None:
        raise ValueError("must include a UTC offset")
    return value


def _blank_to_none(value: str | None) -> str | None:
    return value or None


# Stripped; an empty or whitespace-only value is stored as null.
Provider = Annotated[
    str | None,
    StringConstraints(strip_whitespace=True, max_length=200),
    AfterValidator(_blank_to_none),
]
Code = Annotated[
    str | None,
    StringConstraints(strip_whitespace=True, max_length=100),
    AfterValidator(_blank_to_none),
]


def _iana(value: str | None) -> str | None:
    if value is None:
        return None
    try:
        ZoneInfo(value)
    except ZoneInfoNotFoundError, ValueError, OSError:
        raise ValueError("must be an IANA time zone such as Europe/Lisbon") from None
    return value


Timezone = Annotated[str | None, Field(max_length=64), AfterValidator(_iana)]
Instant = Annotated[datetime | None, AfterValidator(_aware)]
Price = Annotated[int, Field(ge=0, le=2_000_000_000)]


class _BookingBody(BaseModel):
    model_config = ConfigDict(extra="forbid")

    def _check(self) -> None:
        starts, ends = getattr(self, "starts_at", None), getattr(self, "ends_at", None)
        if starts is not None and ends is not None and ends < starts:
            raise ValueError("ends_at must not be before starts_at")


class BookingCreate(_BookingBody):
    # Optional so offline clients can create bookings with their own id.
    id: uuid.UUID | None = None
    type: BookingType
    stop_id: uuid.UUID | None = None
    provider: Provider = None
    confirmation_code: Code = None
    starts_at: Instant = None
    ends_at: Instant = None
    start_place_id: uuid.UUID | None = None
    end_place_id: uuid.UUID | None = None
    timezone: Timezone = None
    price_minor: Price | None = None
    currency: CurrencyCode | None = None
    details: dict[str, Any] = Field(default_factory=dict)
    # Who the booking is for; empty = everyone. Not sent (an email import) lets the caller choose
    # the default.
    traveller_ids: list[uuid.UUID] = Field(default_factory=list, max_length=100)

    def model_post_init(self, __context: object) -> None:
        self._check()
        if (self.price_minor is None) != (self.currency is None):
            raise ValueError("price_minor and currency must be set together")


class BookingUpdate(_BookingBody):
    """PATCH body: only sent fields change; `null` clears the optional ones."""

    type: BookingType | None = None
    stop_id: uuid.UUID | None = None
    provider: Provider = None
    confirmation_code: Code = None
    starts_at: Instant = None
    ends_at: Instant = None
    start_place_id: uuid.UUID | None = None
    end_place_id: uuid.UUID | None = None
    timezone: Timezone = None
    price_minor: Price | None = None
    currency: CurrencyCode | None = None
    details: dict[str, Any] | None = None
    traveller_ids: list[uuid.UUID] | None = Field(default=None, max_length=100)

    def model_post_init(self, __context: object) -> None:
        for field in ("type", "details", "traveller_ids"):
            if field in self.model_fields_set and getattr(self, field) is None:
                raise ValueError(f"{field} must not be null")
        self._check()


class BookingOut(BaseModel):
    """The attachment key is server-owned and private: clients only see `has_attachment`."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    version: int
    created_at: datetime
    updated_at: datetime
    deleted_at: datetime | None
    trip_id: uuid.UUID
    stop_id: uuid.UUID | None
    type: str
    provider: str | None
    confirmation_code: str | None
    starts_at: datetime | None
    ends_at: datetime | None
    start_place_id: uuid.UUID | None
    end_place_id: uuid.UUID | None
    timezone: str | None
    price_minor: int | None
    currency: str | None
    details: dict[str, Any]
    has_attachment: bool
    attachment_version: int
    source: str
    traveller_ids: list[uuid.UUID]

    @classmethod
    def from_model(cls, booking: Booking) -> BookingOut:
        fields = {n: getattr(booking, n) for n in cls.model_fields if n != "has_attachment"}
        return cls(has_attachment=booking.attachment_key is not None, **fields)


class InboxAddressOut(BaseModel):
    """The user's personal address for forwarding booking emails."""

    address: str
