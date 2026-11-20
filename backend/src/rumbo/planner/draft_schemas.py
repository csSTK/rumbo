"""What the model returns for a draft. Separate from the stored `DraftProposal`: the model gives
a `location_hint` and never a place id; ids only come from the resolve step. Unknown fields
(e.g. an invented `place_id`) are ignored on validation."""

import re
from collections.abc import Sequence
from datetime import time
from typing import Annotated, Any

from pydantic import BaseModel, Field, StringConstraints, field_validator, model_validator

from rumbo.trips.itinerary_schemas import StopKind

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Hint = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]
Text = Annotated[str, StringConstraints(max_length=2_000)]


class LlmDraftStop(BaseModel):
    name: Name
    kind: StopKind
    location_hint: Hint  # "Praia da Ursa, Sintra": used for geocoding only
    duration_minutes: Annotated[int, Field(ge=0, le=100_000)] | None = None
    # local arrival time "HH:MM"; only used to check stops against flights/trains of the day
    arrival_time: time | None = None
    reason: Text  # one sentence, shown to the user

    @field_validator("arrival_time", mode="before")
    @classmethod
    def _plain_hh_mm(cls, value: Any) -> time | None:
        """Only a plain local "HH:MM" string: no zone, seconds or numbers (the checks compare
        against naive local times)."""
        if value is None:
            return None
        if not isinstance(value, str) or not re.fullmatch(r"([01]\d|2[0-3]):[0-5]\d", value):
            raise ValueError('arrival_time must be a local time like "14:30"')
        return time(int(value[:2]), int(value[3:]))


class LlmDraftDay(BaseModel):
    title: Name
    stops: Annotated[list[LlmDraftStop], Field(max_length=100)]  # last stop = where you sleep


class LlmDraft(BaseModel):
    region: Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)]
    days: Annotated[list[LlmDraftDay], Field(min_length=1, max_length=60)]
    assumptions: Annotated[list[Text], Field(max_length=50)]


MAX_STAY_NIGHTS = 60


class LlmDraftLodging(BaseModel):
    """Where to sleep for nights `first_night`..`last_night` (0-based, inclusive) of a stay. The
    name and hint are untrusted text: the hint is only used for a lodging search, and the place
    comes from that search, never from the model."""

    name: Name
    location_hint: Hint
    first_night: Annotated[int, Field(ge=0, le=MAX_STAY_NIGHTS - 1)]
    last_night: Annotated[int, Field(ge=0, le=MAX_STAY_NIGHTS - 1)]

    @model_validator(mode="after")
    def _ordered(self) -> "LlmDraftLodging":
        if self.last_night < self.first_night:
            raise ValueError("last_night must not be before first_night")
        return self


def check_lodging_nights(nights: int, lodgings: Sequence[Any]) -> None:
    """Every lodging inside the stay's `nights` and no two sharing a night (ValueError)."""
    taken: set[int] = set()
    for lodging in lodgings:
        first, last = lodging.first_night, lodging.last_night
        if last >= nights:
            raise ValueError("a lodging must lie inside the nights of its stay")
        span = set(range(first, last + 1))
        if span & taken:
            raise ValueError("lodgings of a stay must not share a night")
        taken |= span


class LlmDraftStay(BaseModel):
    """A base: `nights` consecutive days spent at one place. Days of the draft are assigned to
    the stays in order."""

    name: Name
    location_hint: Hint  # geocoded like a stop's hint
    nights: Annotated[int, Field(ge=1, le=MAX_STAY_NIGHTS)]
    lodgings: Annotated[list[LlmDraftLodging], Field(max_length=MAX_STAY_NIGHTS)] = []

    @model_validator(mode="after")
    def _lodgings_inside_the_stay(self) -> "LlmDraftStay":
        check_lodging_nights(self.nights, self.lodgings)
        return self


class LlmStayDraft(LlmDraft):
    """A draft that may group its days into stays. Without stays it is a plain draft; with
    stays the nights must add up to the number of days (else the output is invalid)."""

    stays: Annotated[list[LlmDraftStay], Field(max_length=60)] = []

    @model_validator(mode="after")
    def _nights_cover_the_days(self) -> "LlmStayDraft":
        if self.stays and sum(s.nights for s in self.stays) != len(self.days):
            raise ValueError("the nights of all stays must add up to the number of days")
        return self
