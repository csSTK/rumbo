"""Schemas of the email extraction (docs/AI_FLOW.md section 4).

`ExtractionResult` is what the model returns. It is untrusted and deliberately lenient (unknown
fields are ignored, details are a list of key/value pairs so strict JSON-schema providers accept
it); `ExtractedBooking` is what we store in `InboundEmail.extracted` after our own validation
against the typed booking schemas. The model never supplies ids: trip and place ids come from
our code.
"""

import uuid
from typing import Annotated, Any

from pydantic import BaseModel, ConfigDict, Field

MAX_BOOKINGS = 40  # drafts kept per answer; the rest counts as dropped, not a failure
MAX_DETAILS = 30


class _Lenient(BaseModel):
    model_config = ConfigDict(extra="ignore")


class DetailItem(_Lenient):
    key: Annotated[str, Field(max_length=60)]
    value: str | int | None = None


class BookingDraft(_Lenient):
    """One booking as the model read it from the mail."""

    type: str
    provider: str | None = None
    confirmation_code: str | None = None
    starts_at: str | None = None  # ISO 8601
    ends_at: str | None = None
    start_location: str | None = None  # text for a map search, never an id
    end_location: str | None = None
    price: str | int | float | None = None  # amount in major units, e.g. "240.50"
    currency: str | None = None  # ISO 4217
    details: Annotated[list[DetailItem], Field(max_length=MAX_DETAILS)] = Field(
        default_factory=list
    )


class ExtractionResult(_Lenient):
    is_booking: bool
    bookings: list[BookingDraft] = Field(default_factory=list)  # capped in validate_result
    confidence: Annotated[float, Field(ge=0, le=1)] = 0.0


class NoteCode(BaseModel):
    """A note the server made about a draft, as a code the review page translates."""

    code: Annotated[str, Field(max_length=60)]
    params: Annotated[
        dict[Annotated[str, Field(max_length=40)], Annotated[str, Field(max_length=100)]],
        Field(max_length=5),
    ] = Field(default_factory=dict)


class ExtractedBooking(BaseModel):
    """A validated draft the user reviews. Shape mirrors `BookingCreate` plus place texts."""

    type: str
    provider: str | None = None
    confirmation_code: str | None = None
    starts_at: str | None = None
    ends_at: str | None = None
    start_location: str | None = None
    end_location: str | None = None
    start_place_id: uuid.UUID | None = None
    end_place_id: uuid.UUID | None = None
    price_minor: int | None = None
    currency: str | None = None
    details: dict[str, Any] = Field(default_factory=dict)
    trip_id: uuid.UUID | None = None
    notes: list[str] = Field(default_factory=list)  # free text (old drafts); shown as is
    note_codes: list[NoteCode] = Field(default_factory=list)
