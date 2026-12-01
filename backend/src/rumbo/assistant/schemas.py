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


class ChatMessageOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    role: Literal["user", "assistant", "tool"]
    content: list[dict[str, Any]]
    proposal: dict[str, Any] | None
    proposal_status: Literal["pending", "confirmed", "rejected"] | None
    created_at: datetime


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
