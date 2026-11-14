import uuid
from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, StringConstraints

CAPTION_MAX_LENGTH = 500

Caption = Annotated[str, StringConstraints(strip_whitespace=True, max_length=CAPTION_MAX_LENGTH)]


class PhotoOut(BaseModel):
    """A journal photo. Storage keys never leave the server; files are fetched through
    `/photos/{id}/file` and `/photos/{id}/thumb`."""

    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    day_id: uuid.UUID
    uploader_user_id: uuid.UUID | None
    width: int
    height: int
    taken_at: datetime | None
    caption: str | None
    content_type: str
    created_at: datetime


class PhotoUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    caption: Caption | None = None
