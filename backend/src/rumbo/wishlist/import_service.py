"""Wishlist import: resolve parsed rows to places (preview) and save the chosen ones (commit).

Preview never writes wishlist items: rows without coordinates are looked up by title through the
Geocoder (shared place cache, same path as place search), rows with coordinates (KML) keep them.
Commit appends the chosen items in order in the caller's transaction (all or nothing).
"""

import asyncio
import math
import unicodedata
import uuid
from typing import Literal

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from tzfpy import get_tz

from rumbo.common.geo import EARTH_RADIUS_M
from rumbo.integrations.country import UNKNOWN_COUNTRY, country_for_point
from rumbo.integrations.geocoding import GeocodedPlace, Geocoder, GeocodingError
from rumbo.integrations.geocoding.base import BBox
from rumbo.pois.service import explore_bbox, upsert_places
from rumbo.trips.access import ROLE_RANK, TripAccess
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Place, Stay, Trip
from rumbo.wishlist import service
from rumbo.wishlist.importing import ImportRow
from rumbo.wishlist.models import WishlistItem
from rumbo.wishlist.schemas import (
    ImportCandidate,
    ImportCommitItem,
    ImportPreviewRow,
    WishlistItemCreate,
)

GEOCODE_CONCURRENCY = 4
GEOCODE_DEADLINE_SECONDS = 25.0
DUPLICATE_RADIUS_M = 30.0
FAR_KM_CITY_TRIP = 50.0
FAR_KM_OTHER = 300.0


def _distance_m(a: tuple[float, float], b: tuple[float, float]) -> float:
    """Haversine distance between two (longitude, latitude) points."""
    lon1, lat1, lon2, lat2 = map(math.radians, (*a, *b))
    h = (
        math.sin((lat2 - lat1) / 2) ** 2
        + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    )
    return 2 * EARTH_RADIUS_M * math.asin(min(1.0, math.sqrt(h)))


def _fold(text: str) -> str:
    """Case- and accent-insensitive form for comparing names."""
    decomposed = unicodedata.normalize("NFKD", text.casefold())
    return " ".join("".join(c for c in decomposed if not unicodedata.combining(c)).split())


def _area_distance_km(point: tuple[float, float], area: Place) -> float:
    """Distance from `point` to the place's box (0 inside), else to the place's point."""
    box = area.bbox
    if box is None or box[0] > box[2]:
        return _distance_m(point, area.location) / 1000
    lon = min(max(point[0], box[0]), box[2])
    lat = min(max(point[1], box[1]), box[3])
    return _distance_m(point, (lon, lat)) / 1000


async def trip_area(db: AsyncSession, trip: Trip) -> list[Place]:
    """The places that make up the trip area: the destination and the live stays' places."""
    ids = list(
        await db.scalars(
            select(Stay.place_id).where(Stay.trip_id == trip.id, Stay.deleted_at.is_(None))
        )
    )
    if trip.destination_place_id is not None:
        ids.append(trip.destination_place_id)
    if not ids:
        return []
    places = await db.scalars(
        select(Place).where(Place.id.in_(set(ids)), Place.deleted_at.is_(None))
    )
    return list(places)


async def geocoding_bias(
    db: AsyncSession, trip: Trip
) -> tuple[tuple[float, float] | None, BBox | None]:
    """`(near, bbox)` for title lookups: the trip destination point; for city trips also its
    stored box when it is small enough (the rule place search and Explore use)."""
    if trip.destination_place_id is None:
        return None, None
    place = await db.get(Place, trip.destination_place_id)
    if place is None or place.deleted_at is not None:
        return None, None
    near = place.location
    bbox = explore_bbox(place.bbox) if trip.travel_style == "city_trip" else None
    return near, bbox


async def geocode_titles(
    titles: list[str],
    geocoder: Geocoder,
    near: tuple[float, float] | None,
    bbox: BBox | None,
    *,
    deadline: float | None = None,
    lang: str | None = None,
) -> list[GeocodedPlace | None]:
    """The best match per title (None when nothing was found, the lookup failed or the overall
    deadline passed). At most `GEOCODE_CONCURRENCY` lookups run at once."""
    if not titles:
        return []
    gate = asyncio.Semaphore(GEOCODE_CONCURRENCY)

    async def one(title: str) -> GeocodedPlace | None:
        async with gate:
            try:
                found = await geocoder.search(title, near, bbox, None, lang=lang)
            except GeocodingError:
                return None
        return found[0] if found else None

    tasks = [asyncio.ensure_future(one(t)) for t in titles]
    _, pending = await asyncio.wait(
        tasks, timeout=GEOCODE_DEADLINE_SECONDS if deadline is None else deadline
    )
    for task in pending:
        task.cancel()
    if pending:
        await asyncio.gather(*pending, return_exceptions=True)
    return [None if t in pending else t.result() for t in tasks]


async def build_preview(
    db: AsyncSession,
    access: TripAccess,
    rows: list[ImportRow],
    found: list[GeocodedPlace | None],
) -> list[ImportPreviewRow]:
    """One preview row per parsed row. Geocoded matches are stored in the shared place cache
    (flushed, the caller commits); nothing is written to `wishlist_items`."""
    matched = [(i, g) for i, g in enumerate(found) if g is not None]
    stored = await upsert_places(db, [g for _, g in matched])
    places = {i: p for (i, _), p in zip(matched, stored, strict=True)}

    existing = list(
        await db.scalars(
            select(Place)
            .join(WishlistItem, WishlistItem.place_id == Place.id)
            .where(WishlistItem.trip_id == access.trip.id, WishlistItem.deleted_at.is_(None))
        )
    )
    wished_ids = {p.id for p in existing}
    wished_points = [p.location for p in existing]

    def duplicate(place_id: uuid.UUID | None, point: tuple[float, float]) -> bool:
        if place_id in wished_ids:
            return True
        return any(_distance_m(point, w) <= DUPLICATE_RADIUS_M for w in wished_points)

    area = await trip_area(db, access.trip)
    far_km = FAR_KM_CITY_TRIP if access.trip.travel_style == "city_trip" else FAR_KM_OTHER

    out: list[ImportPreviewRow] = []
    for index, row in enumerate(rows):
        candidate: ImportCandidate | None = None
        point: tuple[float, float] | None = None
        place = places.get(index)
        if place is not None:
            point = place.location
            candidate = ImportCandidate(
                place_id=place.id,
                name=place.name,
                longitude=point[0],
                latitude=point[1],
                address=place.address,
            )
        elif row.lat is not None and row.lon is not None:
            point = (row.lon, row.lat)
            candidate = ImportCandidate(
                place_id=None, name=row.name, longitude=row.lon, latitude=row.lat, address=None
            )
        status: Literal["matched", "unmatched", "duplicate"] = "unmatched"
        if candidate is not None and point is not None:
            status = "duplicate" if duplicate(candidate.place_id, point) else "matched"
        distance_km: float | None = None
        flag: Literal["far", "unsure"] | None = None
        if point is not None and area:
            distance_km = round(min(_area_distance_km(point, a) for a in area), 1)
            if distance_km > far_km:
                flag = "far"
        if flag is None and place is not None and _fold(row.name) not in _fold(place.name):
            flag = "unsure"
        out.append(
            ImportPreviewRow(
                index=index,
                name=row.name,
                note=row.note,
                status=status,
                candidate=candidate,
                distance_km=distance_km,
                flag=flag,
            )
        )
    return out


async def commit_items(
    db: AsyncSession, access: TripAccess, items: list[ImportCommitItem]
) -> list[WishlistItem]:
    """Append the items in the given order, all or nothing (the caller commits, and rolls back
    when this raises). Coordinate items get a new user place, which the wishlist item makes
    usable by the trip."""
    if ROLE_RANK[access.role] < ROLE_RANK["editor"]:
        raise HTTPException(403, "Not allowed for your role")
    await lock_trip(db, access.trip.id)
    saved: list[WishlistItem] = []
    for item in items:
        if item.place_id is not None:
            body = WishlistItemCreate(place_id=item.place_id, note=item.note)
            saved.append(await service.create_item(db, access, body, commit=False))
            continue
        if item.name is None or item.latitude is None or item.longitude is None:
            raise HTTPException(422, "name, latitude and longitude are required")
        timezone = get_tz(item.longitude, item.latitude) or "UTC"
        country = country_for_point(item.longitude, item.latitude) or UNKNOWN_COUNTRY
        place = Place(
            name=item.name,
            location=(item.longitude, item.latitude),
            country_code=country,
            timezone=timezone,
        )
        db.add(place)
        await db.flush()
        position = len(await service.live_items(db, access.trip.id))
        wish = WishlistItem(
            trip_id=access.trip.id,
            place_id=place.id,
            note=item.note,
            added_by_user_id=access.user.id,
            position=position,
        )
        db.add(wish)
        await db.flush()
        saved.append(wish)
    return saved
