import uuid
from datetime import date, datetime, time
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

StopKind = Literal["sight", "food", "sleep", "fuel", "charging", "transport", "other"]
DayTitle = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Position = Annotated[int, Field(ge=0, le=100_000)]
Minutes = Annotated[int, Field(ge=0, le=2_000_000_000)]


def _check_times(arrival: time | None, departure: time | None) -> None:
    if arrival is not None and departure is not None and departure < arrival:
        raise ValueError("planned_departure must not be before planned_arrival")


class DayCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # Optional so offline clients can create days with their own id.
    id: uuid.UUID | None = None
    title: DayTitle | None = None
    notes: Annotated[str, StringConstraints(max_length=20_000)] | None = None
    position: Position | None = None  # default: append; larger values are clamped
    stay_id: uuid.UUID | None = None  # a stay of this trip


class DayUpdate(BaseModel):
    """PATCH body: only sent fields change. `position` moves the day; null clears the others."""

    model_config = ConfigDict(extra="forbid")

    title: DayTitle | None = None
    notes: Annotated[str, StringConstraints(max_length=20_000)] | None = None
    overnight_stop_id: uuid.UUID | None = None
    position: Position | None = None
    stay_id: uuid.UUID | None = None  # a stay of this trip; null detaches the day
    lodging_id: uuid.UUID | None = None  # a live lodging of this trip; null clears it


class StopCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: uuid.UUID | None = None
    place_id: uuid.UUID
    kind: StopKind = "other"
    planned_arrival: time | None = None
    planned_departure: time | None = None
    duration_minutes: Minutes | None = None
    notes: Annotated[str, StringConstraints(max_length=20_000)] | None = None
    position: Position | None = None
    hours_confirmed_for: date | None = None

    def model_post_init(self, __context: object) -> None:
        _check_times(self.planned_arrival, self.planned_departure)


class StopUpdate(BaseModel):
    """PATCH body: only sent fields change. `day_id` moves the stop to another day of the trip."""

    model_config = ConfigDict(extra="forbid")

    day_id: uuid.UUID | None = None
    position: Position | None = None
    place_id: uuid.UUID | None = None
    kind: StopKind | None = None
    planned_arrival: time | None = None
    planned_departure: time | None = None
    duration_minutes: Minutes | None = None
    notes: Annotated[str, StringConstraints(max_length=20_000)] | None = None
    hours_confirmed_for: date | None = None

    def model_post_init(self, __context: object) -> None:
        for field in ("day_id", "place_id", "kind"):
            if field in self.model_fields_set and getattr(self, field) is None:
                raise ValueError(f"{field} must not be null")
        _check_times(self.planned_arrival, self.planned_departure)


class PlaceBrief(BaseModel):
    """Place details embedded in a stop so clients can draw it without a second request."""

    id: uuid.UUID
    name: str
    longitude: float
    latitude: float
    country_code: str
    # Server-side only (not in the API): lets readers name the place in their own language
    # (`pois.place_names.place_name`); `name` is the English display name.
    names: dict[str, str] = Field(default_factory=dict, exclude=True)
    category: str | None = Field(default=None, exclude=True)
    unnamed: bool = Field(default=False, exclude=True)


class StopOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    day_id: uuid.UUID
    position: int
    place_id: uuid.UUID
    place: PlaceBrief
    kind: str
    planned_arrival: time | None
    planned_departure: time | None
    duration_minutes: int | None
    notes: str | None
    source: str
    hours_confirmed_for: date | None
    version: int
    created_at: datetime
    updated_at: datetime


class DayOut(BaseModel):
    id: uuid.UUID
    trip_id: uuid.UUID
    position: int
    title: str | None
    notes: str | None
    overnight_stop_id: uuid.UUID | None
    stay_id: uuid.UUID | None
    lodging_id: uuid.UUID | None
    version: int
    created_at: datetime
    updated_at: datetime
    stops: list[StopOut]


Nights = Annotated[int, Field(ge=1, le=365)]


class StayCreate(BaseModel):
    """Creating a stay also creates its `nights` days at the stay's position."""

    model_config = ConfigDict(extra="forbid")

    id: uuid.UUID | None = None
    place_id: uuid.UUID
    nights: Nights
    notes: Annotated[str, StringConstraints(max_length=20_000)] | None = None
    position: Position | None = None  # default: append; larger values are clamped


class StayUpdate(BaseModel):
    """PATCH body: only sent fields change. `nights` adds or removes days at the stay's end,
    `position` moves the stay together with its days."""

    model_config = ConfigDict(extra="forbid")

    place_id: uuid.UUID | None = None
    nights: Nights | None = None
    notes: Annotated[str, StringConstraints(max_length=20_000)] | None = None
    position: Position | None = None

    def model_post_init(self, __context: object) -> None:
        for field in ("place_id", "nights", "position"):
            if field in self.model_fields_set and getattr(self, field) is None:
                raise ValueError(f"{field} must not be null")


class StayOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    trip_id: uuid.UUID
    place_id: uuid.UUID
    position: int
    nights: int
    notes: str | None
    version: int
    created_at: datetime
    updated_at: datetime


LodgingNotes = Annotated[str, StringConstraints(max_length=20_000)]
LodgingDayIds = Annotated[list[uuid.UUID], Field(min_length=1, max_length=366)]


class LodgingCreate(BaseModel):
    """`day_ids`: live days of the trip, consecutive by position. A day already in another
    lodging is a 409 unless `replace` moves it here."""

    model_config = ConfigDict(extra="forbid")

    id: uuid.UUID | None = None
    place_id: uuid.UUID
    day_ids: LodgingDayIds
    notes: LodgingNotes | None = None
    booking_id: uuid.UUID | None = None  # a live accommodation/campsite booking of this trip
    replace: bool = False


class LodgingUpdate(BaseModel):
    """PATCH body: only sent fields change. `day_ids` replaces the lodging's day set (days left
    out lose it); `notes` and `booking_id` accept null to clear."""

    model_config = ConfigDict(extra="forbid")

    place_id: uuid.UUID | None = None
    day_ids: LodgingDayIds | None = None
    notes: LodgingNotes | None = None
    booking_id: uuid.UUID | None = None
    replace: bool = False

    def model_post_init(self, __context: object) -> None:
        for field in ("place_id", "day_ids"):
            if field in self.model_fields_set and getattr(self, field) is None:
                raise ValueError(f"{field} must not be null")


class LodgingOut(BaseModel):
    id: uuid.UUID
    trip_id: uuid.UUID
    place_id: uuid.UUID
    place: PlaceBrief
    booking_id: uuid.UUID | None
    notes: str | None
    day_ids: list[uuid.UUID]  # live days of this lodging, in day order
    version: int
    created_at: datetime
    updated_at: datetime


class LegOut(BaseModel):
    """Derived route between two consecutive stops. Read-only; clients never edit legs.

    `status`: computed (leg data present), uncomputed (routing unavailable, failed or no route;
    retry with POST /legs/recompute) or not_applicable (the trip has no vehicle profile).
    """

    # An origin leg (road trips with a trip origin) has no stop on the origin side: the start
    # leg has from_stop_id null, the end leg to_stop_id null.
    from_stop_id: uuid.UUID | None
    to_stop_id: uuid.UUID | None
    origin_end: Literal["start", "end"] | None = None
    status: Literal["computed", "uncomputed", "not_applicable"]
    mode: str | None = None
    distance_m: int | None = None
    duration_s: int | None = None
    geometry: list[tuple[float, float]] | None = None
    toll_countries: list[str] = []
    # Metres on unpaved roads and a ferry crossing; None = not known (older legs, walking legs).
    unpaved_m: int | None = None
    has_ferry: bool | None = None
    computed_at: datetime | None = None
    version: int | None = None
