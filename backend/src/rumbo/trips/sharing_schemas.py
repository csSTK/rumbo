"""Schemas of the share-link API.

`SharedTripOut` is what an anonymous visitor sees. It is an explicit allowlist: no member,
user, booking, expense, document or AI data, no notes, no budget, and no row versions or
timestamps. Add a field here only if it is safe to show to anyone holding the link.
"""

import uuid
from datetime import date, datetime, time

from pydantic import BaseModel, ConfigDict


class ShareLinkOut(BaseModel):
    """Returned once on creation: the token is never stored in plain text."""

    token: str
    created_at: datetime


class ShareLinkStatus(BaseModel):
    """Whether the trip has an active link. Never carries the token."""

    active: bool
    created_at: datetime | None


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


class SharedStop(BaseModel):
    id: uuid.UUID
    position: int
    kind: str
    planned_arrival: time | None
    planned_departure: time | None
    duration_minutes: int | None
    place: SharedPlace


class SharedDay(BaseModel):
    position: int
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


class SharedTripOut(BaseModel):
    trip: SharedTripInfo
    days: list[SharedDay]
    legs: list[SharedLeg]


class CopyRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    start_date: date
