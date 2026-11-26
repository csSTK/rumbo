from datetime import datetime

from pydantic import BaseModel


class CalendarFeedStatus(BaseModel):
    active: bool
    created_at: datetime | None


class CalendarFeedOut(BaseModel):
    """Returned once, when the feed is created or rotated; the token is never readable again."""

    url: str
    created_at: datetime
