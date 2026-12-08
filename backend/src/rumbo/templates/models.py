"""Trip templates: trip_templates (a reusable trip skeleton owned by one user).

`payload` holds the versioned snapshot (`schema_version`) of the source trip's structure. Not a
synced table: templates are managed through the REST API only. A template belongs to its owner
(deleted with the user); `source_trip_id` is only a hint and is set NULL when the trip is deleted.
"""

import uuid
from typing import Any

from sqlalchemy import CheckConstraint, ForeignKey, String, Text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base, IdTimestampMixin
from rumbo.trips.models import TRAVEL_STYLES, _in


class TripTemplate(IdTimestampMixin, Base):
    __tablename__ = "trip_templates"
    __table_args__ = (
        CheckConstraint("char_length(title) BETWEEN 1 AND 200", name="title_length"),
        CheckConstraint(
            "description IS NULL OR char_length(description) <= 2000", name="description_length"
        ),
        CheckConstraint(_in("travel_style", TRAVEL_STYLES), name="travel_style"),
        CheckConstraint("day_count >= 0", name="day_count"),
    )

    owner_user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), index=True
    )
    title: Mapped[str] = mapped_column(String(200))
    description: Mapped[str | None] = mapped_column(Text, default=None)
    travel_style: Mapped[str] = mapped_column(String(20))
    day_count: Mapped[int]
    schema_version: Mapped[int]
    payload: Mapped[dict[str, Any]] = mapped_column(JSONB)
    source_trip_id: Mapped[uuid.UUID | None] = mapped_column(
        ForeignKey("trips.id", ondelete="SET NULL"), default=None
    )
