import uuid
from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field

from rumbo.trips.itinerary_schemas import PlaceBrief


def _blank_to_none(value: object) -> object:
    """Trim text; an empty string means 'no value'."""
    if isinstance(value, str):
        return value.strip() or None
    return value


Note = Annotated[str, Field(max_length=2000)]
Category = Annotated[str, Field(max_length=50)]
Position = Annotated[int, Field(ge=0, le=100_000)]
# Trim first, then check the length: trailing whitespace must not count.
TrimmedNote = Annotated[Note | None, BeforeValidator(_blank_to_none)]
TrimmedCategory = Annotated[Category | None, BeforeValidator(_blank_to_none)]


class WishlistItemCreate(BaseModel):
    """`position` default: append, larger values are clamped."""

    model_config = ConfigDict(extra="forbid")

    id: uuid.UUID | None = None
    place_id: uuid.UUID
    note: TrimmedNote = None
    category: TrimmedCategory = None
    position: Position | None = None


class WishlistItemUpdate(BaseModel):
    """Only sent fields change; the place of an item is fixed (delete and add another)."""

    model_config = ConfigDict(extra="forbid")

    note: TrimmedNote = None
    category: TrimmedCategory = None
    position: Position | None = None

    def model_post_init(self, __context: object) -> None:
        if "position" in self.model_fields_set and self.position is None:
            raise ValueError("position must not be null")


class WishlistItemOut(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    trip_id: uuid.UUID
    place_id: uuid.UUID
    place: PlaceBrief
    note: str | None
    category: str | None
    added_by_user_id: uuid.UUID | None
    position: int
    version: int
    created_at: datetime
