"""What the model returns for a draft. Separate from the stored `DraftProposal`: the model gives
a `location_hint` and never a place id; ids only come from the resolve step. Unknown fields
(e.g. an invented `place_id`) are ignored on validation."""

from typing import Annotated

from pydantic import BaseModel, Field, StringConstraints, model_validator

from rumbo.trips.itinerary_schemas import StopKind

Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Hint = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]
Text = Annotated[str, StringConstraints(max_length=2_000)]


class LlmDraftStop(BaseModel):
    name: Name
    kind: StopKind
    location_hint: Hint  # "Praia da Ursa, Sintra": used for geocoding only
    duration_minutes: Annotated[int, Field(ge=0, le=100_000)] | None = None
    reason: Text  # one sentence, shown to the user


class LlmDraftDay(BaseModel):
    title: Name
    stops: Annotated[list[LlmDraftStop], Field(max_length=100)]  # last stop = where you sleep


class LlmDraft(BaseModel):
    region: Annotated[str, StringConstraints(strip_whitespace=True, max_length=200)]
    days: Annotated[list[LlmDraftDay], Field(min_length=1, max_length=60)]
    assumptions: Annotated[list[Text], Field(max_length=50)]


MAX_STAY_NIGHTS = 60


class LlmDraftStay(BaseModel):
    """A base: `nights` consecutive days spent at one place. Days of the draft are assigned to
    the stays in order."""

    name: Name
    location_hint: Hint  # geocoded like a stop's hint
    nights: Annotated[int, Field(ge=1, le=MAX_STAY_NIGHTS)]


class LlmStayDraft(LlmDraft):
    """A draft that may group its days into stays. Without stays it is a plain draft; with
    stays the nights must add up to the number of days (else the output is invalid)."""

    stays: Annotated[list[LlmDraftStay], Field(max_length=60)] = []

    @model_validator(mode="after")
    def _nights_cover_the_days(self) -> "LlmStayDraft":
        if self.stays and sum(s.nights for s in self.stays) != len(self.days):
            raise ValueError("the nights of all stays must add up to the number of days")
        return self
