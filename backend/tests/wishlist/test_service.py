"""Wishlist service: reusable by sync and the import commit (no commit with `commit=False`)."""

import uuid

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Place, Trip, TripMember
from rumbo.wishlist import service
from rumbo.wishlist.models import WishlistItem
from rumbo.wishlist.schemas import WishlistItemCreate, WishlistItemUpdate


async def _setup(db: AsyncSession, role: str = "owner") -> tuple[TripAccess, Place]:
    user = User(email=f"{uuid.uuid4()}@example.com")
    trip = Trip(title="T", travel_style="city_trip")
    place = Place(
        name="Lisboa",
        location=(-9.14, 38.72),
        country_code="PT",
        timezone="Europe/Lisbon",
        external_ref=f"osm:{uuid.uuid4()}",
    )
    db.add_all([user, trip, place])
    await db.flush()
    db.add(TripMember(trip_id=trip.id, user_id=user.id, role=role))
    await db.flush()
    return TripAccess(trip=trip, user=user, role=role), place


async def test_create_without_commit_appends_in_order(db_session: AsyncSession) -> None:
    access, place = await _setup(db_session)
    items = [
        await service.create_item(
            db_session, access, WishlistItemCreate(place_id=place.id), commit=False
        )
        for _ in range(3)
    ]
    assert [i.position for i in items] == [0, 1, 2]
    assert all(i.added_by_user_id == access.user.id for i in items)


async def test_create_rejects_viewer(db_session: AsyncSession) -> None:
    access, place = await _setup(db_session, "viewer")
    with pytest.raises(HTTPException) as err:
        await service.create_item(db_session, access, WishlistItemCreate(place_id=place.id))
    assert err.value.status_code == 403


async def test_update_and_delete_roundtrip(db_session: AsyncSession) -> None:
    access, place = await _setup(db_session)
    a = await service.create_item(db_session, access, WishlistItemCreate(place_id=place.id))
    b = await service.create_item(db_session, access, WishlistItemCreate(place_id=place.id))
    await service.update_item(db_session, access, b.id, WishlistItemUpdate(position=0, note="n"))
    await service.delete_item(db_session, access, b.id)
    live = list(
        await db_session.scalars(
            select(WishlistItem).where(
                WishlistItem.trip_id == access.trip.id, WishlistItem.deleted_at.is_(None)
            )
        )
    )
    assert [(i.id, i.position) for i in live] == [(a.id, 0)]
