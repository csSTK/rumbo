import uuid
from datetime import datetime
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints


class ChatSessionCreate(BaseModel):
    title: str | None = Field(default=None, min_length=1, max_length=200)


class ChatSessionOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    trip_id: uuid.UUID
    title: str | None
    created_at: datetime
    last_message_at: datetime
    # A reply is being written right now (the turn lease is held and not expired).
    turn_running: bool = False


class ChatPlaceOut(BaseModel):
    """A place the assistant mentioned in its reply (from this turn's tool results)."""

    place_id: uuid.UUID
    name: str
    category: str | None
    lat: float
    lon: float
    opening_hours: str | None


class ChatMessageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    role: Literal["user", "assistant", "tool"]
    content: list[dict[str, Any]]
    proposal: dict[str, Any] | None
    proposal_status: Literal["pending", "confirmed", "rejected"] | None
    created_at: datetime
    # Computed from the stored messages (see `places.message_outs`), not stored.
    places: list[ChatPlaceOut] = []


class AddPlaceIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    place_ids: list[uuid.UUID] = Field(min_length=1, max_length=10)
    day_id: uuid.UUID


class ViewContext(BaseModel):
    """What the user has open in the app. Validated against the trip before use."""

    model_config = ConfigDict(extra="forbid")

    day_id: uuid.UUID | None = None
    stop_id: uuid.UUID | None = None


class ChatMessageIn(BaseModel):
    model_config = ConfigDict(extra="forbid")

    text: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=8000)]
    view: ViewContext | None = None


class ConfirmOut(BaseModel):
    message: ChatMessageOut
    applied: int
