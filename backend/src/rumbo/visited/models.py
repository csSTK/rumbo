"""Where I've been cache: one computed result per user, rebuilt when the inputs change.

Not trip data and never synced. `fingerprint` identifies the inputs the payload was computed from,
so a stale row is detected without recomputing. Deleting the user deletes the row (ON DELETE
CASCADE). `TripMember.count_in_visited` (trips/models.py) is the per-member switch that decides
which trips feed the result.
"""

import datetime as dt
import uuid
from typing import Any

from sqlalchemy import DateTime, ForeignKey, Text
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from rumbo.common.db import Base


class VisitedCache(Base):
    __tablename__ = "visited_cache"

    user_id: Mapped[uuid.UUID] = mapped_column(
        ForeignKey("users.id", ondelete="CASCADE"), primary_key=True
    )
    fingerprint: Mapped[str] = mapped_column(Text)
    payload: Mapped[dict[str, Any]] = mapped_column(JSONB)
    computed_at: Mapped[dt.datetime] = mapped_column(DateTime(timezone=True))
