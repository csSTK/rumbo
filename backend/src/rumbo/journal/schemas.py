import uuid
from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, StringConstraints

from rumbo.journal.models import TripTrack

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


class TrackOut(BaseModel):
    """A day's GPX track; `geometry` is a GeoJSON LineString ([lon, lat] pairs, simplified)."""

    id: uuid.UUID
    day_id: uuid.UUID
    point_count: int
    source: str
    created_at: datetime
    geometry: dict[str, object]

    @classmethod
    def from_track(cls, track: TripTrack) -> TrackOut:
        return cls(
            id=track.id,
            day_id=track.day_id,
            point_count=track.point_count,
            source=track.source,
            created_at=track.created_at,
            geometry={
                "type": "LineString",
                "coordinates": [[lon, lat] for lon, lat in track.geometry],
            },
        )


class TrackDaysOut(BaseModel):
    """Ids of the trip's days that have an imported track (lets clients skip per-day requests)."""

    day_ids: list[uuid.UUID]
