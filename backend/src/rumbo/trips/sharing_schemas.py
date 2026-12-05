"""Schemas of the share-link API.

`SharedTripOut` is what an anonymous visitor sees. It is an explicit allowlist: no member,
user, booking, expense, document or AI data, no notes, no budget, and no row versions or
timestamps. Add a field here only if it is safe to show to anyone holding the link.
"""

import uuid
from datetime import date, datetime, time

from pydantic import BaseModel, ConfigDict, model_validator


class ShareLinkOut(BaseModel):
    """Returned once on creation: the token is never stored in plain text."""

    token: str
    created_at: datetime
    include_origin: bool
    include_wishlist: bool = False


class ShareLinkCreate(BaseModel):
    """Optional body of the create call: whether the link shows the trip origin."""

    model_config = ConfigDict(extra="forbid")

    include_origin: bool = False
    include_wishlist: bool = False


class ShareLinkUpdate(BaseModel):
    """None = unchanged; at least one field is required."""

    model_config = ConfigDict(extra="forbid")

    include_origin: bool | None = None
    include_wishlist: bool | None = None

    @model_validator(mode="after")
    def _needs_a_field(self) -> ShareLinkUpdate:
        if self.include_origin is None and self.include_wishlist is None:
            raise ValueError("include_origin or include_wishlist is required")
        return self


class ShareLinkStatus(BaseModel):
    """Whether the trip has an active link. Never carries the token."""

    active: bool
    created_at: datetime | None
    include_origin: bool = False
    include_wishlist: bool = False


class SharedPlace(BaseModel):
    name: str
    longitude: float
    latitude: float


class SharedDestination(SharedPlace):
    """The trip destination: a place plus its area, so the map can fit a city."""

    bbox: tuple[float, float, float, float] | None


class SharedTripInfo(BaseModel):
    title: str
    start_date: date | None
    end_date: date | None
    travel_style: str
    destination: SharedDestination | None
    origin: SharedPlace | None  # only on a link the owner opted in


class SharedStop(BaseModel):
    id: uuid.UUID
    position: int
    kind: str
    planned_arrival: time | None
    planned_departure: time | None
    duration_minutes: int | None
    place: SharedPlace


class SharedStay(BaseModel):
    """A run of nights at one place: place name, coordinates and night count only (no notes)."""

    position: int
    nights: int
    place: SharedPlace


class SharedDay(BaseModel):
    position: int
    date: date | None  # the trip start date plus the day position; None without a start date
    stay_position: int | None  # `SharedStay.position` of the stay this day belongs to
    title: str | None
    lodging: SharedPlace | None  # where the group sleeps: name + coordinates only
    stops: list[SharedStop]


class SharedLeg(BaseModel):
    from_stop_id: uuid.UUID
    to_stop_id: uuid.UUID
    mode: str
    distance_m: int
    duration_s: int
    geometry: list[tuple[float, float]] | None


class SharedOriginLeg(BaseModel):
    """A leg from ('start') or to ('end') the trip origin; `stop_id` is the stop at the far end."""

    origin_end: str
    stop_id: uuid.UUID
    mode: str
    distance_m: int
    duration_s: int
    geometry: list[tuple[float, float]] | None


class SharedTripOut(BaseModel):
    trip: SharedTripInfo
    stays: list[SharedStay]
    days: list[SharedDay]
    legs: list[SharedLeg]
    origin_legs: list[SharedOriginLeg]  # empty unless the link shows the origin


class CopyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    start_date: date
