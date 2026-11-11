"""Trip, day, stop and leg helpers for API and service tests."""

from datetime import UTC, datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Place, RouteLeg

NEW = {"title": "Portugal", "travel_style": "road_trip"}


async def _trip(actor, **extra) -> str:  # type: ignore[no-untyped-def]
    r = await actor.post("/api/trips", {**NEW, **extra})
    assert r.status_code == 201, r.text
    return r.json()["id"]


async def _place(db: AsyncSession, name: str = "Cabo da Roca") -> str:
    place = Place(name=name, location=(-9.5, 38.78), country_code="PT", timezone="Europe/Lisbon")
    db.add(place)
    await db.commit()
    return str(place.id)


async def _day(actor, trip: str, **body) -> dict:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip}/days", body)
    assert r.status_code == 201, r.text
    return r.json()


async def _stop(actor, trip: str, day: str, place: str, **body) -> dict:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip}/days/{day}/stops", {"place_id": place, **body})
    assert r.status_code == 201, r.text
    return r.json()


async def _days(actor, trip: str) -> list[dict]:  # type: ignore[no-untyped-def]
    r = await actor.get(f"/api/trips/{trip}/days")
    assert r.status_code == 200, r.text
    return r.json()


def _leg(trip: str, a: dict, b: dict, km: int, minutes: int = 30) -> RouteLeg:
    return RouteLeg(
        trip_id=trip,
        from_stop_id=a["id"],
        to_stop_id=b["id"],
        mode="drive",
        distance_m=km * 1000,
        duration_s=minutes * 60,
        computed_at=datetime.now(UTC),
    )
