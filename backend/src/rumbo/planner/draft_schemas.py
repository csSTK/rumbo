"""What the model returns for a draft. Separate from the stored `DraftProposal`: the model gives
a `location_hint` and never a place id; ids only come from the resolve step. Unknown fields
(e.g. an invented `place_id`) are ignored on validation."""

from typing import Annotated

from pydantic import BaseModel, Field, StringConstraints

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
