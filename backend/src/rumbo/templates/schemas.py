import uuid
from datetime import date, datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, StringConstraints, model_validator

from rumbo.trips.schemas import Title

Description = Annotated[str, StringConstraints(max_length=2000)]


class TemplateCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    title: Title
    description: Description | None = None


class TemplateUpdate(BaseModel):
    """Both fields optional; an explicit `description: null` clears it, `title` cannot be null."""

    model_config = ConfigDict(extra="forbid")

    title: Title | None = None
    description: Description | None = None

    @model_validator(mode="after")
    def _title_not_null(self) -> TemplateUpdate:
        if "title" in self.model_fields_set and self.title is None:
            raise ValueError("title must not be null")
        return self


class TemplateUse(BaseModel):
    """Start a trip from a template: title defaults to the template's, no start date = undated."""

    model_config = ConfigDict(extra="forbid")

    title: Title | None = None
    start_date: date | None = None


class TemplateOut(BaseModel):
    id: uuid.UUID
    title: str
    description: str | None
    travel_style: str
    day_count: int
    stay_names: list[str]
    preview_points: list[tuple[float, float]]
    created_at: datetime
    updated_at: datetime
