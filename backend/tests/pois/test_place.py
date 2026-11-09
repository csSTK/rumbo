import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError, IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Place


def _place(**kwargs: object) -> Place:
    values: dict[str, object] = {
        "name": "Cabo da Roca",
        "location": (-9.5, 38.78),
        "country_code": "PT",
        "timezone": "Europe/Lisbon",
    } | kwargs
    return Place(**values)


async def test_place_location_is_a_geography_point(db_session: AsyncSession) -> None:
    place = _place()
    db_session.add(place)
    await db_session.flush()
    row = (
        await db_session.execute(
            text(
                "SELECT ST_X(location::geometry), ST_Y(location::geometry),"
                " ST_SRID(location::geometry), pg_typeof(location)::text FROM places WHERE id = :id"
            ),
            {"id": place.id},
        )
    ).one()
    assert (round(row[0], 2), round(row[1], 2), row[2], row[3]) == (-9.5, 38.78, 4326, "geography")


async def test_place_location_has_gist_index(db_session: AsyncSession) -> None:
    row = (
        await db_session.execute(
            text(
                "SELECT indexdef FROM pg_indexes"
                " WHERE tablename = 'places' AND indexdef ILIKE '%gist%'"
            )
        )
    ).first()
    assert row is not None and "location" in row[0]


async def test_place_external_ref_unique_when_set(db_session: AsyncSession) -> None:
    db_session.add_all([_place(), _place(name="No ref 2")])  # several without ref are fine
    await db_session.flush()
    db_session.add(_place(external_ref="osm:node/1"))
    await db_session.flush()
    db_session.add(_place(external_ref="osm:node/1"))
    with pytest.raises(IntegrityError):
        await db_session.flush()


async def test_place_has_sync_columns_and_optional_fields(db_session: AsyncSession) -> None:
    place = _place(
        address="Rua 1",
        category="viewpoint",
        opening_hours="24/7",
        price_hint_minor=500,
        price_hint_currency="EUR",
    )
    db_session.add(place)
    await db_session.flush()
    assert place.version == 1 and place.deleted_at is None


@pytest.mark.parametrize("bad", [{"country_code": "PRT"}, {"price_hint_minor": -1}])
async def test_place_rejects_invalid_values(
    db_session: AsyncSession, bad: dict[str, object]
) -> None:
    db_session.add(_place(**bad))
    with pytest.raises(DBAPIError):
        await db_session.flush()
