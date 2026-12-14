import uuid

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.sync.schemas import PlaceRow
from rumbo.trips.models import Place


def _place() -> Place:
    return Place(
        name="Museu",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )


async def test_opening_hours_checked_at_defaults_to_none(db_session: AsyncSession) -> None:
    place = _place()
    db_session.add(place)
    await db_session.commit()
    await db_session.refresh(place)
    assert place.opening_hours_checked_at is None


async def test_sync_place_row_does_not_expose_opening_hours_checked_at() -> None:
    assert "opening_hours_checked_at" not in PlaceRow.model_fields
