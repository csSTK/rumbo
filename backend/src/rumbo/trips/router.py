import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.limits import link_limiters
from rumbo.auth.models import User
from rumbo.budget.fx import get_rate_source
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.integrations.fx import RateSource
from rumbo.integrations.routing import Router, get_router
from rumbo.trips import clone, invite_links, invites, service
from rumbo.trips.access import TripAccess, require_trip_role
from rumbo.trips.invite_limit import enforce_invite_limits
from rumbo.trips.schemas import (
    DuplicateRequest,
    FormerMemberOut,
    InvitationOut,
    InviteLinkCreate,
    InviteLinkCreated,
    InviteLinkOut,
    InviteOut,
    InviteRequest,
    MemberOut,
    MyMembershipOut,
    MyMembershipUpdate,
    RoleUpdate,
    TripCreate,
    TripOut,
    TripUpdate,
)
from rumbo.trips.template_limit import enforce_template_limit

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
async def get_trip(trip_id: uuid.UUID, access: AnyMember, db: Db) -> TripOut:
    return await service.get_trip(db, access)


@router.patch("/{trip_id}")
async def update_trip(
    trip_id: uuid.UUID,
    body: TripUpdate,
    access: Editor,
    db: Db,
    routing: Annotated[Router, Depends(get_router)],
    rates: Annotated[RateSource, Depends(get_rate_source)],
) -> TripOut:
    return await service.update_trip(db, access, body, routing, rates)


@router.post("/{trip_id}/duplicate", status_code=status.HTTP_201_CREATED)
async def duplicate_trip(
    trip_id: uuid.UUID,
    request: Request,
    access: AnyMember,
    db: Db,
    settings: Annotated[Settings, Depends(get_settings)],
    routing: Annotated[Router, Depends(get_router)],
    rates: Annotated[RateSource, Depends(get_rate_source)],
    body: DuplicateRequest | None = None,
) -> TripOut:
    enforce_template_limit(request, settings, access.user.id)
    body = body or DuplicateRequest()
    return await clone.duplicate_trip(db, access, routing, body.title, body.start_date, rates)


@router.delete("/{trip_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_trip(trip_id: uuid.UUID, access: Owner, db: Db) -> Response:
    await service.delete_trip(db, access)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/{trip_id}/members/me")
async def my_membership(trip_id: uuid.UUID, access: AnyMember, db: Db) -> MyMembershipOut:
    return await service.get_my_membership(db, access)


@router.patch("/{trip_id}/members/me")
async def update_my_membership(
    trip_id: uuid.UUID, body: MyMembershipUpdate, access: AnyMember, db: Db
) -> MyMembershipOut:
    """My own switch only, any role; declared before `/members/{user_id}` so `me` never reaches
    the owner-only role change."""
    return await service.set_my_count_in_visited(db, access, body.count_in_visited)


@router.get("/{trip_id}/members")
async def list_members(trip_id: uuid.UUID, access: AnyMember, db: Db) -> list[MemberOut]:
    return await service.list_members(db, access.trip.id)


@router.get("/{trip_id}/former-members")
async def list_former_members(
    trip_id: uuid.UUID, access: AnyMember, db: Db
) -> list[FormerMemberOut]:
    return await service.list_former_members(db, access.trip.id)


@router.post("/{trip_id}/members", status_code=status.HTTP_201_CREATED)
async def invite_member(
    trip_id: uuid.UUID,
    body: InviteRequest,
    request: Request,
    access: Owner,
    db: Db,
    settings: Annotated[Settings, Depends(get_settings)],
) -> InviteOut:
    enforce_invite_limits(request, settings, access.user.id, body.email)
    return await invites.invite_member(
        db,
        settings,
        access,
        body.email,
        body.role,
        mail_cap=link_limiters(request, settings).instance,
    )


@router.get("/{trip_id}/invites")
async def list_trip_invites(trip_id: uuid.UUID, access: Owner, db: Db) -> list[InviteOut]:
    return await invites.list_trip_invites(db, access.trip.id)


@router.delete("/{trip_id}/invites/{invite_id}", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_invite(
    trip_id: uuid.UUID, invite_id: uuid.UUID, access: Owner, db: Db
) -> Response:
    await invites.revoke(db, access, invite_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{trip_id}/invite-links", status_code=status.HTTP_201_CREATED)
async def create_invite_link(
    trip_id: uuid.UUID,
    body: InviteLinkCreate,
    request: Request,
    access: Owner,
    db: Db,
    settings: Annotated[Settings, Depends(get_settings)],
) -> InviteLinkCreated:
    invite_links.enforce_invite_link_limit(request, settings, access.user.id)
    return await invite_links.create_link(db, settings, access, body)


@router.get("/{trip_id}/invite-links")
async def list_invite_links(trip_id: uuid.UUID, access: Owner, db: Db) -> list[InviteLinkOut]:
    return await invite_links.list_links(db, access.trip.id)


@router.post("/{trip_id}/invite-links/{link_id}/rotate")
async def rotate_invite_link(
    trip_id: uuid.UUID,
    link_id: uuid.UUID,
    request: Request,
    access: Owner,
    db: Db,
    settings: Annotated[Settings, Depends(get_settings)],
) -> InviteLinkCreated:
    invite_links.enforce_invite_link_limit(request, settings, access.user.id)
    return await invite_links.rotate_link(db, settings, access, link_id)


@router.delete("/{trip_id}/invite-links/{link_id}", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_invite_link(
    trip_id: uuid.UUID, link_id: uuid.UUID, access: Owner, db: Db
) -> Response:
    await invite_links.revoke_link(db, access, link_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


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


invitations_router = APIRouter(prefix="/invites", tags=["trips"])


@invitations_router.get("")
async def list_invitations(
    user: Annotated[User, Depends(current_user)], db: Db
) -> list[InvitationOut]:
    return await invites.list_invitations(db, user)


@invitations_router.post("/{invite_id}/accept")
async def accept_invitation(
    invite_id: uuid.UUID, user: Annotated[User, Depends(current_user)], db: Db
) -> TripOut:
    return await invites.accept(db, user, invite_id)


@invitations_router.post("/{invite_id}/decline", status_code=status.HTTP_204_NO_CONTENT)
async def decline_invitation(
    invite_id: uuid.UUID, user: Annotated[User, Depends(current_user)], db: Db
) -> Response:
    await invites.decline(db, user, invite_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)
