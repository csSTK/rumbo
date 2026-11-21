import uuid
from datetime import datetime
from typing import Annotated

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, StringConstraints

from rumbo.checklist.categories import normalize_category

Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
# Known en/de labels are stored as the preset key ('Kleidung' -> 'clothes'); custom text is kept.
Category = Annotated[
    str,
    StringConstraints(strip_whitespace=True, min_length=1, max_length=50),
    AfterValidator(lambda v: normalize_category(v) or v),
]
Quantity = Annotated[int, Field(strict=True, ge=1, le=999)]


class ChecklistItemCreate(BaseModel):
    """`checked_at` only says whether the item starts checked (the server stamps the time and
    records the caller as the checker); `position` default: append, larger values are clamped."""

    model_config = ConfigDict(extra="forbid")

    id: uuid.UUID | None = None
    title: Title
    category: Category | None = None
    quantity: Quantity | None = None
    assignee_user_id: uuid.UUID | None = None
    checked_at: datetime | None = None
    position: Annotated[int, Field(ge=0, le=100_000)] | None = None
    # A private item belongs to the caller (the server sets `private_user_id` and the assignee).
    private: bool = False


class ChecklistItemUpdate(BaseModel):
    """Only sent fields change. `checked_at` null unchecks, any value checks (the server stamps
    the time and the checker); an already checked item keeps its first checker."""

    model_config = ConfigDict(extra="forbid")

    title: Title | None = None
    category: Category | None = None
    quantity: Quantity | None = None
    assignee_user_id: uuid.UUID | None = None
    checked_at: datetime | None = None
    position: Annotated[int, Field(ge=0, le=100_000)] | None = None
    private: bool | None = None

    def model_post_init(self, __context: object) -> None:
        for field in ("title", "position", "private"):
            if field in self.model_fields_set and getattr(self, field) is None:
                raise ValueError(f"{field} must not be null")
