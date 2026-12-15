"""What the model returns when it reads an itinerary from text. The stay, day, stop and lodging
types are the draft's, so the stored proposal and the review/apply flow are the draft's too.
Unknown fields (e.g. an invented `place_id`) are ignored on validation."""

from typing import Annotated

from pydantic import Field

from rumbo.planner.draft_schemas import LlmDraftDay, LlmDraftStay, LlmDraftStop, LlmStayDraft

MAX_IMPORT_STAYS = 30
MAX_IMPORT_DAYS = 60
MAX_IMPORT_STOPS_PER_DAY = 30

__all__ = [
    "MAX_IMPORT_DAYS",
    "MAX_IMPORT_STAYS",
    "MAX_IMPORT_STOPS_PER_DAY",
    "LlmImport",
    "LlmImportDay",
]


class LlmImportDay(LlmDraftDay):
    stops: Annotated[list[LlmDraftStop], Field(max_length=MAX_IMPORT_STOPS_PER_DAY)]


class LlmImport(LlmStayDraft):
    """Stays with nights, days with stops, lodgings: the nights add up to the days (else the
    output is invalid and retried)."""

    days: Annotated[list[LlmImportDay], Field(min_length=1, max_length=MAX_IMPORT_DAYS)]  # type: ignore[assignment]
    stays: Annotated[list[LlmDraftStay], Field(max_length=MAX_IMPORT_STAYS)] = []
