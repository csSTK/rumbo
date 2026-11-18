"""Shared packing list: item writes (called by the sync registry) and member-removal cleanup.

Positions are contiguous 0..n-1 per trip among live items; rows that move are parked at
`position + PARK` first so the partial unique index never sees a transient duplicate.
"""

import uuid

from fastapi import HTTPException, status
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from rumbo.checklist.models import ChecklistItem
from rumbo.checklist.schemas import ChecklistItemCreate, ChecklistItemUpdate
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_service import PARK, _conflict, _insert_at, _invalid
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import TripMember


async def _live_items(db: AsyncSession, trip_id: uuid.UUID) -> list[ChecklistItem]:
    with db.no_autoflush:
        rows = await db.scalars(
            select(ChecklistItem)
            .where(ChecklistItem.trip_id == trip_id, ChecklistItem.deleted_at.is_(None))
            .order_by(ChecklistItem.position)
        )
        return list(rows)


async def _resequence(
    db: AsyncSession, order: list[ChecklistItem], new: ChecklistItem | None = None
) -> None:
    """Number `order` 0..n-1; `new` (an item not stored yet) keeps its slot but is not written."""
    changed = [(i, n) for n, i in enumerate(order) if i is not new and i.position != n]
    if not changed:
        return
    with db.no_autoflush:
        await db.execute(
            update(ChecklistItem)
            .where(ChecklistItem.id.in_([i.id for i, _ in changed]))
            .values(position=ChecklistItem.position + PARK)
            .execution_options(synchronize_session=False)
        )
    for item, pos in changed:
        set_committed_value(item, "position", item.position + PARK)
        item.position = pos
    await db.flush()


async def _require_member(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> None:
    if await db.get(TripMember, (trip_id, user_id)) is None:
        raise _invalid("assignee_user_id must be a trip member")


async def _get_item(db: AsyncSession, trip_id: uuid.UUID, item_id: uuid.UUID) -> ChecklistItem:
    item = await db.get(ChecklistItem, item_id)
    if item is None or item.trip_id != trip_id or item.deleted_at is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Checklist item not found")
    return item


def _set_checked(item: ChecklistItem, checked: bool, user_id: uuid.UUID) -> None:
    """Checking stamps the server time and the caller; an already checked item is left alone."""
    if checked and item.checked_at is None:
        item.checked_at = func.now()
        item.checked_by_user_id = user_id
    elif not checked and item.checked_at is not None:
        item.checked_at = None
        item.checked_by_user_id = None


async def create_item(
    db: AsyncSession, access: TripAccess, body: ChecklistItemCreate, *, commit: bool = True
) -> ChecklistItem:
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    if body.assignee_user_id is not None:
        await _require_member(db, trip_id, body.assignee_user_id)
    if body.id is not None and await db.get(ChecklistItem, body.id) is not None:
        raise _conflict("A checklist item with this id already exists")
    item = ChecklistItem(
        trip_id=trip_id,
        title=body.title,
        category=body.category,
        quantity=body.quantity,
        assignee_user_id=body.assignee_user_id,
        position=0,
    )
    if body.id is not None:
        item.id = body.id
    if body.checked_at is not None:
        _set_checked(item, True, access.user.id)
    order = await _live_items(db, trip_id)
    _insert_at(order, item, body.position)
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
    db: AsyncSession, access: TripAccess, item_id: uuid.UUID, body: ChecklistItemUpdate
) -> ChecklistItem:
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    item = await _get_item(db, trip_id, item_id)
    changes = body.model_dump(exclude_unset=True)
    position = changes.pop("position", None)
    if "checked_at" in changes:
        _set_checked(item, changes.pop("checked_at") is not None, access.user.id)
    if changes.get("assignee_user_id") is not None:
        await _require_member(db, trip_id, changes["assignee_user_id"])
    for field, value in changes.items():
        setattr(item, field, value)
    await db.flush()
    if position is not None:
        order = [i for i in await _live_items(db, trip_id) if i.id != item.id]
        _insert_at(order, item, position)
        await _resequence(db, order)
    await db.commit()
    await db.refresh(item)
    return item


async def delete_item(db: AsyncSession, access: TripAccess, item_id: uuid.UUID) -> None:
    """Soft delete; the remaining items close the gap."""
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    item = await db.get(ChecklistItem, item_id, populate_existing=True)
    if item is None or item.trip_id != trip_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Checklist item not found")
    if item.deleted_at is not None:
        return
    item.deleted_at = func.now()
    await db.flush()
    await _resequence(db, [i for i in await _live_items(db, trip_id) if i.id != item.id])
    await db.commit()


async def clear_assignments(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """Unassign a member from every item of the trip, soft-deleted ones included (they still hold
    the composite FK). Bumps `version` so clients pull the change. Does not commit."""
    await db.execute(
        update(ChecklistItem)
        .where(ChecklistItem.trip_id == trip_id, ChecklistItem.assignee_user_id == user_id)
        .values(
            assignee_user_id=None,
            version=ChecklistItem.version + 1,
            updated_at=func.now(),
        )
        .execution_options(synchronize_session=False)
    )
