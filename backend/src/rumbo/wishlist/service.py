"""Trip wishlist: item writes (called by the router, the sync registry and the import commit).

Positions are contiguous 0..n-1 per trip among live items; rows that move are parked at
`position + PARK` first so the partial unique index never sees a transient duplicate.
Writes take the trip lock. `create_item(commit=False)` appends without committing so an import
can add many items in one transaction (the caller commits).
"""

import uuid

from fastapi import HTTPException, status
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from rumbo.trips.access import ROLE_RANK, TripAccess
from rumbo.trips.itinerary_schemas import PlaceBrief
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import Place
from rumbo.trips.ordering import PARK, conflict, insert_at, invalid
from rumbo.trips.places import usable_in_trip
from rumbo.wishlist.models import WishlistItem
from rumbo.wishlist.schemas import WishlistItemCreate, WishlistItemOut, WishlistItemUpdate


async def live_items(db: AsyncSession, trip_id: uuid.UUID) -> list[WishlistItem]:
    with db.no_autoflush:
        rows = await db.scalars(
            select(WishlistItem)
            .where(WishlistItem.trip_id == trip_id, WishlistItem.deleted_at.is_(None))
            .order_by(WishlistItem.position)
        )
        return list(rows)


async def _resequence(
    db: AsyncSession, order: list[WishlistItem], new: WishlistItem | None = None
) -> None:
    """Number `order` 0..n-1; `new` (an item not stored yet) keeps its slot but is not written."""
    changed = [(i, n) for n, i in enumerate(order) if i is not new and i.position != n]
    if not changed:
        return
    with db.no_autoflush:
        await db.execute(
            update(WishlistItem)
            .where(WishlistItem.id.in_([i.id for i, _ in changed]))
            .values(position=WishlistItem.position + PARK)
            .execution_options(synchronize_session=False)
        )
    for item, pos in changed:
        set_committed_value(item, "position", item.position + PARK)
        item.position = pos
    await db.flush()


def _require_editor(access: TripAccess) -> None:
    if ROLE_RANK[access.role] < ROLE_RANK["editor"]:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Not allowed for your role")


async def _get_item(db: AsyncSession, trip_id: uuid.UUID, item_id: uuid.UUID) -> WishlistItem:
    item = await db.get(WishlistItem, item_id, populate_existing=True)
    if item is None or item.trip_id != trip_id or item.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Wishlist item not found")
    return item


async def create_item(
    db: AsyncSession, access: TripAccess, body: WishlistItemCreate, *, commit: bool = True
) -> WishlistItem:
    trip_id = access.trip.id
    _require_editor(access)
    await lock_trip(db, trip_id)
    if not await usable_in_trip(db, trip_id, body.place_id):
        raise invalid("place_id does not exist")
    if body.id is not None and await db.get(WishlistItem, body.id) is not None:
        raise conflict("A wishlist item with this id already exists")
    item = WishlistItem(
        trip_id=trip_id,
        place_id=body.place_id,
        note=body.note,
        category=body.category,
        added_by_user_id=access.user.id,
        position=0,
    )
    if body.id is not None:
        item.id = body.id
    order = await live_items(db, trip_id)
    insert_at(order, item, body.position)
    await _resequence(db, order, new=item)
    item.position = order.index(item)
    db.add(item)
    if commit:
        await db.commit()
        await db.refresh(item)
    else:
        await db.flush()  # the caller owns the transaction
    return item


async def update_item(
    db: AsyncSession,
    access: TripAccess,
    item_id: uuid.UUID,
    body: WishlistItemUpdate,
    *,
    commit: bool = True,
) -> WishlistItem:
    trip_id = access.trip.id
    _require_editor(access)
    await lock_trip(db, trip_id)
    item = await _get_item(db, trip_id, item_id)
    changes = body.model_dump(exclude_unset=True)
    position = changes.pop("position", None)
    for field, value in changes.items():
        if getattr(item, field) != value:  # an untouched attribute must not bump the version
            setattr(item, field, value)
    await db.flush()
    if position is not None:
        order = [i for i in await live_items(db, trip_id) if i.id != item.id]
        insert_at(order, item, position)
        await _resequence(db, order)
    if commit:
        await db.commit()
        await db.refresh(item)
    else:
        await db.flush()
    return item


async def delete_item(
    db: AsyncSession, access: TripAccess, item_id: uuid.UUID, *, commit: bool = True
) -> None:
    """Soft delete (idempotent); the remaining items close the gap."""
    trip_id = access.trip.id
    _require_editor(access)
    await lock_trip(db, trip_id)
    item = await db.get(WishlistItem, item_id, populate_existing=True)
    if item is None or item.trip_id != trip_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Wishlist item not found")
    if item.deleted_at is not None:
        return
    item.deleted_at = func.now()
    await db.flush()
    await _resequence(db, [i for i in await live_items(db, trip_id) if i.id != item.id])
    if commit:
        await db.commit()


async def item_outs(db: AsyncSession, items: list[WishlistItem]) -> list[WishlistItemOut]:
    ids = {i.place_id for i in items}
    places: dict[uuid.UUID, Place] = {}
    if ids:
        places = {p.id: p for p in await db.scalars(select(Place).where(Place.id.in_(ids)))}
    outs = []
    for i in items:
        p = places[i.place_id]
        longitude, latitude = p.location
        brief = PlaceBrief(
            id=p.id,
            name=p.name,
            longitude=longitude,
            latitude=latitude,
            country_code=p.country_code,
        )
        fields = {n: getattr(i, n) for n in WishlistItemOut.model_fields if n != "place"}
        outs.append(WishlistItemOut(place=brief, **fields))
    return outs


async def restore_item(db: AsyncSession, access: TripAccess, item_id: uuid.UUID) -> None:
    """Brings a soft-deleted item back at the end of the list (flush only, the caller commits).
    A live item is left as it is."""
    trip_id = access.trip.id
    _require_editor(access)
    await lock_trip(db, trip_id)
    item = await db.get(WishlistItem, item_id, populate_existing=True)
    if item is None or item.trip_id != trip_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Wishlist item not found")
    if item.deleted_at is None:
        return
    live = await live_items(db, trip_id)
    item.position = max((i.position for i in live), default=-1) + 1
    item.deleted_at = None
    await db.flush()
