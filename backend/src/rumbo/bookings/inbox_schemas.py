"""Wire types of the import review API."""

import uuid
from datetime import datetime
from typing import Literal

from pydantic import BaseModel, ConfigDict

from rumbo.bookings.extraction_schemas import ExtractedBooking
from rumbo.bookings.schemas import BookingCreate, BookingOut

InboxStatus = Literal["pending", "parsed", "needs_review", "failed", "ignored"]


class DraftPlaceOut(BaseModel):
    """A place the import resolved: its name for the review form and its IANA zone."""

    id: uuid.UUID
    name: str
    timezone: str | None = None


class DraftOut(ExtractedBooking):
    """A proposed booking plus its review state. `index` addresses it in the confirm/dismiss
    calls."""

    index: int
    # IANA zone of the file (.ics), else the resolved start place's zone, else None.
    timezone: str | None = None
    start_place: DraftPlaceOut | None = None
    end_place: DraftPlaceOut | None = None
    confirmed_booking_id: uuid.UUID | None = None
    dismissed: bool = False


class InboundEmailOut(BaseModel):
    """Metadata and drafts only: neither the raw mail nor its storage key leaves the server."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    received_at: datetime
    subject: str
    sender: str
    status: InboxStatus
    error: str | None
    drafts: list[DraftOut]
    raw_available: bool
    kind: Literal["email", "file"] = "email"
    file_name: str | None = None
    # Only on an upload: the same file is already waiting for review, and this is that entry.
    already_waiting: bool = False
    # Only on that entry: its trip (when the user is still a member of it), so the review screen
    # can say which trip it belongs to.
    waiting_trip_id: uuid.UUID | None = None
    waiting_trip_title: str | None = None


class ConfirmDraftIn(BaseModel):
    """The (possibly edited) booking the user confirms and the trip it goes into."""

    model_config = ConfigDict(extra="forbid")

    trip_id: uuid.UUID
    booking: BookingCreate


class ConfirmedBookingOut(BookingOut):
    """The booking of a confirmed draft. `original_missing`: the draft came from a file import
    whose stored original could not be read, so the booking was saved without its attachment."""

    original_missing: bool = False
