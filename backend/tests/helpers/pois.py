"""POI test helpers: a fake POI source and place/trip/stop builders for hint tests."""

import uuid

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.pois import PoiCategory, PoiResult
from rumbo.trips.models import Day, Place, Stop


class FakeSource:
    def __init__(self) -> None:
        self.calls: list[tuple[object, int, list[PoiCategory]]] = []
        self.error: Exception | None = None

    async def search_around(self, point, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        self.calls.append((point, radius_m, list(categories)))
        if self.error:
            raise self.error
        cat = categories[0]
        return [
            PoiResult(
                osm_id=f"node/{cat.value}{round(point[1] * 100)}",
                name=f"{cat.value} near {point[1]}",
                longitude=point[0],
                latitude=point[1],
                category=cat,
                details={},
            )
        ]

    async def search_indoor(self, point, radius_m, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("not used by this test")

    async def search_bbox(self, bbox, categories, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("not used by this test")

    async def search_along(self, line, radius_m, categories, limit=None):  # type: ignore[no-untyped-def]
        raise AssertionError("hints search around a point")


async def _place(db: AsyncSession, name: str, lon: float, lat: float) -> Place:
    p = Place(name=name, location=(lon, lat), country_code="PT", timezone="Europe/Lisbon")
    db.add(p)
    await db.flush()
    return p


async def _setup(actor, db: AsyncSession, *, start="2026-05-01"):  # type: ignore[no-untyped-def]
    body = {"title": "T", "travel_style": "road_trip"}
    if start:
        body["start_date"] = start
    trip = (await actor.post("/api/trips", body)).json()
    tid = uuid.UUID(trip["id"])
    d0 = Day(trip_id=tid, position=0)
    d1 = Day(trip_id=tid, position=1)
    db.add_all([d0, d1])
    await db.flush()
    return trip["id"], d0, d1


async def _stop(db: AsyncSession, day: Day, pos: int, place: Place) -> Stop:
    s = Stop(day_id=day.id, position=pos, place_id=place.id)
    db.add(s)
    await db.flush()
    return s
