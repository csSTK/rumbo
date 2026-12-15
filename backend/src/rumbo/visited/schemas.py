"""Where I've been: the payload of one user's visited map and stats."""

import datetime as dt
import uuid
from typing import Literal

from pydantic import BaseModel, Field


class VisitOut(BaseModel):
    trip_id: uuid.UUID
    day_id: uuid.UUID
    date: dt.date


class VisitedPlaceOut(BaseModel):
    id: uuid.UUID
    name: str
    lon: float
    lat: float
    country: str | None
    kind: Literal["stay", "lodging", "stop"]
    years: list[int]
    trip_ids: list[uuid.UUID]
    visits: list[VisitOut]


class VisitedCountryOut(BaseModel):
    code: str
    years: list[int]
    trip_ids: list[uuid.UUID]


class VisitedTripOut(BaseModel):
    id: uuid.UUID
    name: str
    travel_style: str
    first_date: dt.date
    last_date: dt.date
    countries: list[str]
    years: list[int]


class TripRefOut(BaseModel):
    trip_id: uuid.UUID
    name: str
    date: dt.date


class VisitedStatsOut(BaseModel):
    countries: int = 0
    places: int = 0
    trips: int = 0
    nights: int = 0
    km_driven: float = 0.0
    km_other: float = 0.0
    first_trip: TripRefOut | None = None
    latest_trip: TripRefOut | None = None


class VisitedOut(BaseModel):
    years: list[int] = Field(default_factory=list)
    stats: VisitedStatsOut = Field(default_factory=VisitedStatsOut)
    stats_by_year: dict[int, VisitedStatsOut] = Field(default_factory=dict)
    countries: list[VisitedCountryOut] = Field(default_factory=list)
    places: list[VisitedPlaceOut] = Field(default_factory=list)
    trips: list[VisitedTripOut] = Field(default_factory=list)
