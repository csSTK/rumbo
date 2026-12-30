"""Journal GPX tracks: parsing (defusedxml, no DTD or entities), validation, simplification and
the one-track-per-day store. The upload is untrusted: it is size-capped by the router, parsed with
defusedxml, and every point is range-checked before anything is stored."""

import asyncio
import math
import uuid
from dataclasses import dataclass

from defusedxml import DefusedXmlException
from defusedxml.ElementTree import ParseError, fromstring
from fastapi import HTTPException, status
from sqlalchemy import delete
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.future import select

from rumbo.integrations.routing.simplify import simplify_line
from rumbo.journal.models import TripTrack
from rumbo.journal.photos import get_day, lock_live_day
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Day

MAX_POINTS = 50_000
MAX_STORED_POINTS = 5_000
MAX_ELEMENTS = 200_000
_PRE_THIN_POINTS = 10_000
_FIRST_TOLERANCE_M = 5.0
_MAX_ROUNDS = 5

LonLat = tuple[float, float]


@dataclass(frozen=True)
class SavedTrack:
    track: TripTrack
    created: bool


def _bad(message: str) -> HTTPException:
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, message)


def _local(tag: object) -> str:
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


def parse_gpx(data: bytes) -> list[LonLat]:
    """The track points (lon, lat) in order: all `trkpt` of every segment, else all `rtept`.
    Raises 422 when the file is not a GPX, is hostile (DTD, entities, more than 200,000
    elements), has fewer than two points, more than 50,000, or a point out of range."""
    try:
        root = fromstring(data, forbid_dtd=True, forbid_entities=True, forbid_external=True)
    except DefusedXmlException, ParseError, ValueError, UnicodeError:
        raise _bad("Not a valid GPX file") from None
    if _local(root.tag) != "gpx":
        raise _bad("Not a GPX file")
    found: dict[str, list[LonLat]] = {"trkpt": [], "rtept": []}
    for count, el in enumerate(root.iter(), start=1):
        if count > MAX_ELEMENTS:
            raise _bad("GPX has too many elements")
        tag = _local(el.tag)
        if tag not in found:
            continue
        try:
            lat, lon = float(el.attrib["lat"]), float(el.attrib["lon"])
        except KeyError, ValueError:
            raise _bad("GPX point without valid lat/lon") from None
        if not (
            math.isfinite(lat) and math.isfinite(lon) and -90 <= lat <= 90 and -180 <= lon <= 180
        ):
            raise _bad("GPX point out of range")
        found[tag].append((lon, lat))
        if len(found[tag]) > MAX_POINTS:
            raise _bad(f"GPX has more than {MAX_POINTS} points")
    points = found["trkpt"] or found["rtept"]
    if len(points) < 2:
        raise _bad("GPX needs at least two track points")
    return points


def _thin(points: list[LonLat], limit: int) -> list[LonLat]:
    """Evenly spaced subset of at most `limit` points that keeps the first and the last."""
    step = math.ceil(len(points) / limit)
    thinned = points[::step]
    return thinned if thinned[-1] == points[-1] else [*thinned[:-1], points[-1]]


def simplify(points: list[LonLat]) -> list[LonLat]:
    """At most `MAX_STORED_POINTS` points, keeping the shape. The cost is bounded for crafted
    input: long tracks are first thinned evenly to `_PRE_THIN_POINTS` (a GPS log that dense has no
    detail Douglas-Peucker would keep), then Douglas-Peucker runs with a tolerance that grows 4x per
    round for at most `_MAX_ROUNDS` rounds, and even thinning is the final fallback."""
    if len(points) <= MAX_STORED_POINTS:
        return points
    if len(points) > _PRE_THIN_POINTS:
        points = _thin(points, _PRE_THIN_POINTS)
    tolerance = _FIRST_TOLERANCE_M
    for _ in range(_MAX_ROUNDS):
        result = simplify_line(points, tolerance)
        if len(result) <= MAX_STORED_POINTS:
            return result
        tolerance *= 4
    return _thin(points, MAX_STORED_POINTS)


def _prepare(data: bytes) -> list[LonLat]:
    return simplify(parse_gpx(data))


async def get_track(db: AsyncSession, trip_id: uuid.UUID, day_id: uuid.UUID) -> TripTrack:
    await get_day(db, trip_id, day_id)
    track = await db.scalar(select(TripTrack).where(TripTrack.day_id == day_id))
    if track is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "No track for this day")
    return track


async def track_day_ids(db: AsyncSession, trip_id: uuid.UUID) -> list[uuid.UUID]:
    """Ids of the trip's live days that have a track."""
    rows = await db.scalars(
        select(TripTrack.day_id)
        .join(Day, Day.id == TripTrack.day_id)
        .where(Day.trip_id == trip_id, Day.deleted_at.is_(None))
        .order_by(Day.position)
    )
    return list(rows)


async def save_track(
    db: AsyncSession, access: TripAccess, day_id: uuid.UUID, data: bytes
) -> SavedTrack:
    """Parse and store the GPX as the day's track, replacing an earlier one."""
    # CPU-bound on untrusted input: off the event loop, like the photo processing.
    points = await asyncio.to_thread(_prepare, data)
    await get_day(db, access.trip.id, day_id)
    try:
        await lock_live_day(db, access.trip.id, day_id)
        removed = await db.execute(delete(TripTrack).where(TripTrack.day_id == day_id))
        track = TripTrack(day_id=day_id, geometry=points, point_count=len(points), source="gpx")
        db.add(track)
        # Read back before the commit releases the day lock: a waiting day delete purges the row.
        await db.flush()
        await db.refresh(track)
        await db.commit()
    except IntegrityError:
        await db.rollback()
        raise HTTPException(
            status.HTTP_409_CONFLICT, "Another track upload for this day is in progress"
        ) from None
    return SavedTrack(track, created=removed.rowcount == 0)  # type: ignore[attr-defined]
