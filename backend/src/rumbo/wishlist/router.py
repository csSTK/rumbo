import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.db import get_session
from rumbo.trips.access import TripAccess, require_trip_role
from rumbo.wishlist import service
from rumbo.wishlist.schemas import WishlistItemCreate, WishlistItemOut, WishlistItemUpdate

router = APIRouter(prefix="/trips/{trip_id}/wishlist", tags=["wishlist"])

Viewer = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Db = Annotated[AsyncSession, Depends(get_session)]


@router.get("")
async def list_items(access: Viewer, db: Db) -> list[WishlistItemOut]:
    """The live items in position order (every member, viewers too)."""
    return await service.item_outs(db, await service.live_items(db, access.trip.id))


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_item(access: Viewer, db: Db, body: WishlistItemCreate) -> WishlistItemOut:
    """Owners and editors only (403 for viewers); the place must be usable by the trip (422)."""
    item = await service.create_item(db, access, body)
    return (await service.item_outs(db, [item]))[0]


@router.patch("/{item_id}")
async def update_item(
    access: Viewer, db: Db, item_id: uuid.UUID, body: WishlistItemUpdate
) -> WishlistItemOut:
    item = await service.update_item(db, access, item_id, body)
    return (await service.item_outs(db, [item]))[0]


@router.delete("/{item_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_item(access: Viewer, db: Db, item_id: uuid.UUID) -> Response:
    await service.delete_item(db, access, item_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
