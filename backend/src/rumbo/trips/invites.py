"""Trip invites: the owner invites an email address, the invitee accepts or declines.

Inviting never creates a membership and never reveals whether the address has an account.
Accepting is idempotent and takes a row lock, so two concurrent accepts create one membership.
"""

import uuid
from datetime import UTC, datetime
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import literal_column, select, text
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth import service as auth_service
from rumbo.auth.models import User
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings
from rumbo.notifications.service import create_notification
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Trip, TripInvite, TripMember
from rumbo.trips.schemas import InvitationOut, InviteOut, TripOut
from rumbo.trips.service import _out, conflict


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Invite not found")


def _out_invite(invite: TripInvite) -> InviteOut:
    return InviteOut.model_validate(invite, from_attributes=True)


async def invite_member(
    db: AsyncSession,
    settings: Settings,
    access: TripAccess,
    email: str,
    role: str,
    *,
    mail_cap: RateLimiter | None = None,
) -> InviteOut:
    """Create (or update the role of) the pending invite and mail the address a login link.
    Mailing is the same for known and unknown addresses."""
    existing_user = await db.scalar(select(User).where(User.email == email))
    if existing_user is not None and (
        await db.get(TripMember, (access.trip.id, existing_user.id)) is not None
    ):
        raise conflict("Already a member of this trip")
    # Upsert on the pending index: a concurrent duplicate waits for the first insert, then
    # updates the same row, so both callers get the same invite back (never a unique violation).
    upsert = insert(TripInvite).values(
        trip_id=access.trip.id,
        email=email,
        role=role,
        status="pending",
        invited_by_user_id=access.user.id,
    )
    returning_id: Any = upsert.on_conflict_do_update(
        index_elements=["trip_id", "email"],
        index_where=text("status = 'pending'"),
        set_={"role": upsert.excluded.role},
    ).returning(TripInvite.id, literal_column("(xmax = 0)").label("inserted"))
    invite_id, inserted = (await db.execute(returning_id)).one()
    if inserted and existing_user is not None:
        # Same transaction as the invite; a re-invite updates the row and notifies nobody again.
        create_notification(
            db,
            existing_user.id,
            "trip_invite",
            access.trip.id,
            {"trip": access.trip.title, "url": "/"},
        )
    await db.commit()
    invite = await db.get(TripInvite, invite_id, populate_existing=True)
    if invite is None:
        raise _not_found()
    out = _out_invite(invite)
    await auth_service.request_magic_link(db, settings, email, mail_cap=mail_cap)
    return out


async def list_trip_invites(db: AsyncSession, trip_id: uuid.UUID) -> list[InviteOut]:
    rows = await db.scalars(
        select(TripInvite)
        .where(TripInvite.trip_id == trip_id, TripInvite.status == "pending")
        .order_by(TripInvite.created_at, TripInvite.email)
    )
    return [_out_invite(i) for i in rows.all()]


async def revoke(db: AsyncSession, access: TripAccess, invite_id: uuid.UUID) -> None:
    invite = await db.scalar(
        select(TripInvite)
        .where(TripInvite.id == invite_id, TripInvite.trip_id == access.trip.id)
        .with_for_update()
    )
    if invite is None:
        raise _not_found()
    if invite.status == "revoked":
        return
    if invite.status != "pending":
        raise conflict(f"This invite was already {invite.status}")
    invite.status = "revoked"
    invite.resolved_at = datetime.now(UTC)
    await db.commit()


async def list_invitations(db: AsyncSession, user: User) -> list[InvitationOut]:
    rows = await db.execute(
        select(TripInvite, Trip.title, User.display_name, User.email)
        .join(Trip, Trip.id == TripInvite.trip_id)
        .outerjoin(User, User.id == TripInvite.invited_by_user_id)
        .where(
            TripInvite.email == user.email,
            TripInvite.status == "pending",
            Trip.deleted_at.is_(None),
        )
        .order_by(TripInvite.created_at.desc())
    )
    return [
        InvitationOut(
            id=i.id,
            trip_id=i.trip_id,
            trip_title=title,
            role=i.role,
            invited_by_name=(inviter_name or inviter_email) if inviter_email else None,
            created_at=i.created_at,
        )
        for i, title, inviter_name, inviter_email in rows.all()
    ]


async def _own_invite_locked(db: AsyncSession, user: User, invite_id: uuid.UUID) -> TripInvite:
    """The invite addressed to this user's email, row-locked; 404 for anyone else's."""
    invite = await db.scalar(
        select(TripInvite)
        .where(TripInvite.id == invite_id, TripInvite.email == user.email)
        .with_for_update()
    )
    if invite is None:
        raise _not_found()
    return invite


async def add_member(
    db: AsyncSession,
    trip_id: uuid.UUID,
    user_id: uuid.UUID,
    role: str,
    joined_via_link_id: uuid.UUID | None = None,
) -> bool:
    """Insert the membership unless it exists (no commit). True when a row was added. Shared by
    accepting an email invite and joining through a group invite link."""
    result = await db.execute(
        insert(TripMember)
        .values(trip_id=trip_id, user_id=user_id, role=role, joined_via_link_id=joined_via_link_id)
        .on_conflict_do_nothing(index_elements=["trip_id", "user_id"])
        .returning(TripMember.user_id)
    )
    return result.first() is not None


async def accept(db: AsyncSession, user: User, invite_id: uuid.UUID) -> TripOut:
    invite = await _own_invite_locked(db, user, invite_id)
    trip = await db.get(Trip, invite.trip_id)
    if trip is None or trip.deleted_at is not None:
        raise _not_found()
    if invite.status not in ("pending", "accepted"):
        raise conflict(f"This invite was {invite.status}")
    if invite.status == "pending":
        invite.status = "accepted"
        invite.resolved_at = datetime.now(UTC)
        await add_member(db, trip.id, user.id, invite.role)
        await db.commit()
    member = await db.get(TripMember, (trip.id, user.id))
    if member is None:  # accepted earlier, then removed from the trip
        raise conflict("You are no longer a member of this trip")
    await db.refresh(member)
    return await _out(db, trip, member.role)


async def decline(db: AsyncSession, user: User, invite_id: uuid.UUID) -> None:
    invite = await _own_invite_locked(db, user, invite_id)
    if invite.status == "declined":
        return
    if invite.status != "pending":
        raise conflict(f"This invite was {invite.status}")
    invite.status = "declined"
    invite.resolved_at = datetime.now(UTC)
    await db.commit()
