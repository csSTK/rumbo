import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.trips import service
from rumbo.trips.access import TripAccess, require_trip_role
from rumbo.trips.invite_limit import enforce_invite_limits
from rumbo.trips.schemas import (
    InviteRequest,
    MemberOut,
    RoleUpdate,
    TripCreate,
    TripOut,
    TripUpdate,
)

router = APIRouter(prefix="/trips", tags=["trips"])

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]
Owner = Annotated[TripAccess, Depends(require_trip_role("owner"))]


@router.get("")
async def list_trips(user: Annotated[User, Depends(current_user)], db: Db) -> list[TripOut]:
    return await service.list_trips(db, user)


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_trip(
    body: TripCreate, user: Annotated[User, Depends(current_user)], db: Db
) -> TripOut:
    return await service.create_trip(db, user, body)


@router.get("/{trip_id}")
async def get_trip(trip_id: uuid.UUID, access: AnyMember) -> TripOut:
    return service.get_trip(access)


@router.patch("/{trip_id}")
async def update_trip(trip_id: uuid.UUID, body: TripUpdate, access: Editor, db: Db) -> TripOut:
    return await service.update_trip(db, access, body)


@router.delete("/{trip_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_trip(trip_id: uuid.UUID, access: Owner, db: Db) -> Response:
    await service.delete_trip(db, access)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{trip_id}/members")
async def list_members(trip_id: uuid.UUID, access: AnyMember, db: Db) -> list[MemberOut]:
    return await service.list_members(db, access.trip.id)


@router.post("/{trip_id}/members", status_code=status.HTTP_201_CREATED)
async def invite_member(
    trip_id: uuid.UUID,
    body: InviteRequest,
    request: Request,
    access: Owner,
    db: Db,
    settings: Annotated[Settings, Depends(get_settings)],
) -> MemberOut:
    enforce_invite_limits(request, settings, access.user.id, body.email)
    return await service.invite_member(db, settings, access, body.email, body.role)


@router.patch("/{trip_id}/members/{user_id}")
async def change_role(
    trip_id: uuid.UUID, user_id: uuid.UUID, body: RoleUpdate, access: Owner, db: Db
) -> MemberOut:
    return await service.change_role(db, access, user_id, body.role)


@router.delete("/{trip_id}/members/{user_id}", status_code=status.HTTP_204_NO_CONTENT)
async def remove_member(
    trip_id: uuid.UUID, user_id: uuid.UUID, access: AnyMember, db: Db
) -> Response:
    await service.remove_member(db, access, user_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
