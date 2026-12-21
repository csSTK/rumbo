import uuid
from datetime import datetime
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, model_validator

from rumbo.common.text import clean_text
from rumbo.trips.itinerary_schemas import PlaceBrief


def clean_name(value: object) -> object:
    """Names sit on one line; invisible and bidi characters go before the length check, and a
    name that is empty afterwards counts as no name."""
    if isinstance(value, str):
        return clean_text(value) or None
    return value


def clean_note(value: object) -> object:
    """Notes keep their line breaks; same cleaning order as `clean_name`."""
    if isinstance(value, str):
        return clean_text(value, keep_newlines=True) or None
    return value


Note = Annotated[str, Field(max_length=2000)]
Category = Annotated[str, Field(max_length=50)]
Position = Annotated[int, Field(ge=0, le=100_000)]
# Trim first, then check the length: trailing whitespace must not count.
TrimmedNote = Annotated[Note | None, BeforeValidator(clean_note)]
TrimmedCategory = Annotated[Category | None, BeforeValidator(clean_name)]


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


# --- Import from a Google Takeout saved-places export -------------------------------------------

MAX_IMPORT_ITEMS = 300


class ImportCandidate(BaseModel):
    """The place a row resolved to: a cached place (`place_id`) or just coordinates (KML)."""

    place_id: uuid.UUID | None
    name: str
    longitude: float
    latitude: float
    address: str | None


class ImportPreviewRow(BaseModel):
    index: int
    name: str
    note: str | None
    status: Literal["matched", "unmatched", "duplicate"]
    candidate: ImportCandidate | None
    # Distance of the candidate to the trip area (destination and stays, boxes included); None
    # without a candidate or a trip area. `far`: beyond the trip style's limit; `unsure`: the
    # geocoder match's name does not contain the row title. Informational, nothing is saved.
    distance_km: float | None = None
    flag: Literal["far", "unsure"] | None = None


class ImportPreview(BaseModel):
    rows: list[ImportPreviewRow]
    # New places today's daily place quota still allows (a coordinate row creates one); the
    # review screen preselects at most this many and a commit beyond it is refused.
    place_quota_remaining: int


class ImportCommitItem(BaseModel):
    """Either `place_id` alone, or `name` with `latitude` and `longitude` (a new user place)."""

    model_config = ConfigDict(extra="forbid")

    place_id: uuid.UUID | None = None
    name: (
        Annotated[str, Field(min_length=1, max_length=200), BeforeValidator(clean_name)] | None
    ) = None
    latitude: Annotated[float, Field(ge=-90, le=90, allow_inf_nan=False)] | None = None
    longitude: Annotated[float, Field(ge=-180, le=180, allow_inf_nan=False)] | None = None
    note: TrimmedNote = None

    @model_validator(mode="after")
    def _place_or_coordinates(self) -> ImportCommitItem:
        coordinates = (self.name, self.latitude, self.longitude)
        if self.place_id is not None:
            if any(c is not None for c in coordinates):
                raise ValueError("give place_id or name with latitude and longitude, not both")
        elif any(c is None for c in coordinates):
            raise ValueError("give place_id or name with latitude and longitude")
        return self


class ImportCommit(BaseModel):
    model_config = ConfigDict(extra="forbid")

    items: Annotated[list[ImportCommitItem], Field(min_length=1, max_length=MAX_IMPORT_ITEMS)]
