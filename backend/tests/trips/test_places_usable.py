"""usable_in_trip: a user-created place counts for a trip through its live wishlist items."""

from datetime import UTC, datetime

from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.trips.models import Place, Trip
from rumbo.trips.places import usable_in_trip
from rumbo.wishlist.models import WishlistItem


async def _setup(db: AsyncSession) -> tuple[Trip, Trip, Place]:
    a = Trip(title="A", travel_style="city_trip")
    b = Trip(title="B", travel_style="city_trip")
    place = Place(name="Wished", location=(1.0, 2.0), country_code="PT", timezone="Europe/Lisbon")
    db.add_all([a, b, place])
    await db.flush()
    return a, b, place


async def test_user_place_is_usable_by_the_trip_with_a_live_wishlist_item(db_session) -> None:  # type: ignore[no-untyped-def]
    a, b, place = await _setup(db_session)
    assert not await usable_in_trip(db_session, a.id, place.id)
    db_session.add(WishlistItem(trip_id=a.id, place_id=place.id, position=0))
    await db_session.flush()
    assert await usable_in_trip(db_session, a.id, place.id)
    assert not await usable_in_trip(db_session, b.id, place.id)


async def test_soft_deleted_wishlist_item_does_not_make_a_place_usable(db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, place = await _setup(db_session)
    db_session.add(
        WishlistItem(trip_id=a.id, place_id=place.id, position=0, deleted_at=datetime.now(UTC))
    )
    await db_session.flush()
    assert not await usable_in_trip(db_session, a.id, place.id)


async def test_deleted_place_stays_unusable_despite_wishlist_item(db_session) -> None:  # type: ignore[no-untyped-def]
    a, _, place = await _setup(db_session)
    db_session.add(WishlistItem(trip_id=a.id, place_id=place.id, position=0))
    place.deleted_at = datetime.now(UTC)
    await db_session.flush()
    assert not await usable_in_trip(db_session, a.id, place.id)
