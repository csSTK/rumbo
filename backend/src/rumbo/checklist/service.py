"""Shared packing list: item writes (called by the sync registry) and member-removal cleanup.

Positions are contiguous 0..n-1 among live items of one position space: the shared items of a trip,
or the private items of one owner (so private writes never touch other members' rows). Rows that
move are parked at `position + PARK` first so the partial unique indexes never see a transient
duplicate.
"""

import uuid

from fastapi import HTTPException, status
from sqlalchemy import ColumnElement, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm.attributes import set_committed_value

from rumbo.checklist.models import ChecklistItem
from rumbo.checklist.schemas import ChecklistItemCreate, ChecklistItemUpdate
from rumbo.trips.access import ROLE_RANK, TripAccess
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import TripMember
from rumbo.trips.ordering import PARK, conflict, insert_at, invalid


async def _live_items(
    db: AsyncSession, trip_id: uuid.UUID, owner: uuid.UUID | None
) -> list[ChecklistItem]:
    """Live items of one position space: shared (`owner` None) or `owner`'s private ones."""
    with db.no_autoflush:
        rows = await db.scalars(
            select(ChecklistItem)
            .where(
                ChecklistItem.trip_id == trip_id,
                ChecklistItem.deleted_at.is_(None),
                ChecklistItem.private_user_id.is_(None)
                if owner is None
                else ChecklistItem.private_user_id == owner,
            )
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
        raise invalid("assignee_user_id must be a trip member")


def visible_to(user_id: uuid.UUID) -> ColumnElement[bool]:
    """Shared items plus the user's own private ones."""
    return or_(ChecklistItem.private_user_id.is_(None), ChecklistItem.private_user_id == user_id)


def _hidden(item: ChecklistItem | None, trip_id: uuid.UUID, user_id: uuid.UUID) -> bool:
    """Unknown, of another trip or another member's private item: all look the same (404)."""
    return (
        item is None
        or item.trip_id != trip_id
        or (item.private_user_id is not None and item.private_user_id != user_id)
    )


def _require_role(access: TripAccess, private: bool) -> None:
    """Shared items are editor-only; every member (viewers too) manages their own private ones."""
    if not private and ROLE_RANK[access.role] < ROLE_RANK["editor"]:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Not allowed for your role")


def _owner_assignee(assignee: uuid.UUID | None, owner: uuid.UUID) -> None:
    if assignee is not None and assignee != owner:
        raise invalid("A private item stays assigned to its owner")


async def _get_item(
    db: AsyncSession, trip_id: uuid.UUID, item_id: uuid.UUID, user_id: uuid.UUID
) -> ChecklistItem:
    item = await db.get(ChecklistItem, item_id)
    if _hidden(item, trip_id, user_id) or item is None or item.deleted_at is not None:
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
    _require_role(access, body.private)
    await lock_trip(db, trip_id)
    assignee = body.assignee_user_id
    if body.private:
        _owner_assignee(assignee, access.user.id)
        assignee = access.user.id
    elif assignee is not None:
        await _require_member(db, trip_id, assignee)
    if body.id is not None and await db.get(ChecklistItem, body.id) is not None:
        raise conflict("A checklist item with this id already exists")
    item = ChecklistItem(
        trip_id=trip_id,
        title=body.title,
        category=body.category,
        quantity=body.quantity,
        assignee_user_id=assignee,
        private_user_id=access.user.id if body.private else None,
        ever_shared=not body.private,
        position=0,
    )
    if body.id is not None:
        item.id = body.id
    if body.checked_at is not None:
        _set_checked(item, True, access.user.id)
    order = await _live_items(db, trip_id, item.private_user_id)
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
    db: AsyncSession, access: TripAccess, item_id: uuid.UUID, body: ChecklistItemUpdate
) -> ChecklistItem:
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    item = await _get_item(db, trip_id, item_id, access.user.id)
    changes = body.model_dump(exclude_unset=True)
    position = changes.pop("position", None)
    old_owner = item.private_user_id
    was_private = old_owner is not None
    private = changes.pop("private", was_private)
    # Shared items (before or after the change) need an editor; own private ones any member.
    _require_role(access, was_private and private)
    if "checked_at" in changes:
        _set_checked(item, changes.pop("checked_at") is not None, access.user.id)
    if private:
        if "assignee_user_id" in changes:
            _owner_assignee(changes["assignee_user_id"], access.user.id)
            if changes["assignee_user_id"] is None:
                raise invalid("A private item stays assigned to its owner")
        changes["assignee_user_id"] = access.user.id
        if not was_private:
            item.private_user_id = access.user.id
    else:
        if was_private:
            item.private_user_id = None  # shared again; the assignee stays unless changed
            item.ever_shared = True
        if changes.get("assignee_user_id") is not None:
            await _require_member(db, trip_id, changes["assignee_user_id"])
    for field, value in changes.items():
        if getattr(item, field) != value:  # an untouched attribute must not bump the version
            setattr(item, field, value)
    new_owner = item.private_user_id
    moved_space = new_owner != old_owner
    if moved_space:
        # Park it so it cannot clash with a row of the new space while the old one closes up.
        item.position += 2 * PARK
    await db.flush()
    if moved_space:
        await _resequence(
            db, [i for i in await _live_items(db, trip_id, old_owner) if i.id != item.id]
        )
    if moved_space or position is not None:
        order = [i for i in await _live_items(db, trip_id, new_owner) if i.id != item.id]
        insert_at(order, item, position)
        await _resequence(db, order)
    await db.commit()
    await db.refresh(item)
    return item


async def delete_item(db: AsyncSession, access: TripAccess, item_id: uuid.UUID) -> None:
    """Soft delete; the remaining items close the gap."""
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    item = await db.get(ChecklistItem, item_id, populate_existing=True)
    if item is None or _hidden(item, trip_id, access.user.id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Checklist item not found")
    _require_role(access, item.private_user_id is not None)
    if item.deleted_at is not None:
        return
    item.deleted_at = func.now()
    await db.flush()
    owner = item.private_user_id
    await _resequence(db, [i for i in await _live_items(db, trip_id, owner) if i.id != item.id])
    await db.commit()


async def clear_assignments(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """A member left or was removed. Their private items become blank tombstones (deleted, no
    content, no longer private; nobody else ever saw the content). Sync sends the blank row to
    the other members only when the item was ever shared, never for a never-shared one. Every
    other item they are assigned to is unassigned. Soft-deleted items are included (they still
    hold the composite FKs). Bumps `version` so clients pull the change.
    Does not commit; the caller holds the trip lock."""
    await db.execute(
        update(ChecklistItem)
        .where(ChecklistItem.trip_id == trip_id, ChecklistItem.private_user_id == user_id)
        .values(
            title="",
            category=None,
            quantity=None,
            checked_at=None,
            checked_by_user_id=None,
            private_user_id=None,
            assignee_user_id=None,
            deleted_at=func.coalesce(ChecklistItem.deleted_at, func.now()),
            version=ChecklistItem.version + 1,
            updated_at=func.now(),
        )
        .execution_options(synchronize_session=False)
    )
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
    await _resequence(db, await _live_items(db, trip_id, None))  # close the gaps of removed items
