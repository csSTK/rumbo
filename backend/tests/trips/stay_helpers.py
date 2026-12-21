"""Stay helpers shared by the trips, planner and calendar feed tests."""

import uuid

from rumbo.trips.models import Place


async def _cached(db_session, name: str = "Lisboa") -> str:  # type: ignore[no-untyped-def]
    place = Place(
        name=name,
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db_session.add(place)
    await db_session.commit()
    return str(place.id)


async def _stay(actor, trip: str, place: str, nights: int = 2, **body) -> dict:  # type: ignore[no-untyped-def]
    r = await actor.post(f"/api/trips/{trip}/stays", {"place_id": place, "nights": nights, **body})
    assert r.status_code == 201, r.text
    return r.json()


async def _stays(actor, trip: str) -> list[dict]:  # type: ignore[no-untyped-def]
    r = await actor.get(f"/api/trips/{trip}/stays")
    assert r.status_code == 200, r.text
    return r.json()


def _layout(days: list[dict]) -> list[str | None]:
    return [d["stay_id"] for d in days]


async def _trip_row(actor, trip: str) -> dict:  # type: ignore[no-untyped-def]
    r = await actor.get(f"/api/trips/{trip}")
    return r.json()
