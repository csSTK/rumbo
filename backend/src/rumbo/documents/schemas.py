import uuid
from datetime import date, datetime
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, StringConstraints

DocumentKind = Literal["passport", "visa", "insurance", "id_card", "other"]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]


class DocumentOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    kind: DocumentKind
    title: str
    expires_on: date | None
    trip_id: uuid.UUID | None
    content_type: str
    size: int
    created_at: datetime


class DocumentUpdate(BaseModel):
    """PATCH body: only sent fields change. `kind` and `title` cannot be null."""

    model_config = ConfigDict(extra="forbid")

    kind: DocumentKind | None = None
    title: Title | None = None
    expires_on: date | None = None
    trip_id: uuid.UUID | None = None
