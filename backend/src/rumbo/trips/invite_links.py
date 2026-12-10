"""Group invite links: the owner creates, lists, rotates and revokes 'join this trip' links.

The token is shown once (create, rotate) and stored only as its SHA-256 hash. It is never logged
and never part of an exception message. All writes take the trip row lock, so the one-active-link
rule and rotate/revoke cannot race each other.
"""

import secrets
import uuid
from datetime import UTC, datetime, timedelta

from fastapi import HTTPException, Request, status
from sqlalchemy import ColumnElement, and_, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import hash_token
from rumbo.common.errors import CodedHTTPException
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings
from rumbo.trips.access import TripAccess
from rumbo.trips.locks import lock_trip
from rumbo.trips.models import TripInviteLink, TripMember
from rumbo.trips.schemas import (
    InviteLinkCreate,
    InviteLinkCreated,
    InviteLinkMember,
    InviteLinkOut,
)

_WINDOW_SECONDS = 3600.0


def enforce_invite_link_limit(request: Request, settings: Settings, user_id: uuid.UUID) -> None:
    """Raise 429 (rate_limited) when the user created or rotated too many links this hour. Call
    after authorization and before anything is written."""
    state = request.app.state
    if not hasattr(state, "invite_link_limiter"):
        state.invite_link_limiter = RateLimiter(settings.invite_link_rate_limit, _WINDOW_SECONDS)
    limiter: RateLimiter = state.invite_link_limiter
    if not limiter.allow(str(user_id)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many requests",
            headers={"Retry-After": str(int(_WINDOW_SECONDS))},
        )


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Invite link not found")


def _is_active(link: TripInviteLink, now: datetime) -> bool:
    return link.revoked_at is None and link.expires_at > now and link.use_count < link.max_uses


def _usable(now: datetime) -> ColumnElement[bool]:
    return and_(
        TripInviteLink.revoked_at.is_(None),
        TripInviteLink.expires_at > now,
        TripInviteLink.use_count < TripInviteLink.max_uses,
    )


def _join_url(settings: Settings, token: str) -> str:
    return f"{settings.public_app_url.rstrip('/')}/join/{token}"


def _out(link: TripInviteLink, members: list[InviteLinkMember]) -> InviteLinkOut:
    return InviteLinkOut(
        id=link.id,
        role=link.role,
        expires_at=link.expires_at,
        max_uses=link.max_uses,
        use_count=link.use_count,
        created_at=link.created_at,
        members=members,
    )


def _created(settings: Settings, link: TripInviteLink, token: str) -> InviteLinkCreated:
    return InviteLinkCreated(
        **_out(link, []).model_dump(exclude={"members"}),
        token=token,
        url=_join_url(settings, token),
    )


async def create_link(
    db: AsyncSession, settings: Settings, access: TripAccess, body: InviteLinkCreate
) -> InviteLinkCreated:
    trip_id = access.trip.id
    await lock_trip(db, trip_id)
    now = datetime.now(UTC)
    # A dead link (expired or used up) that was never revoked would still hold the one-active-
    # per-role slot in the database; retire it so a fresh link can be created.
    await db.execute(
        update(TripInviteLink)
        .where(
            TripInviteLink.trip_id == trip_id,
            TripInviteLink.role == body.role,
            TripInviteLink.revoked_at.is_(None),
            or_(
                TripInviteLink.expires_at <= now,
                TripInviteLink.use_count >= TripInviteLink.max_uses,
            ),
        )
        .values(revoked_at=now)
    )
    active = await db.scalar(
        select(TripInviteLink.id).where(
            TripInviteLink.trip_id == trip_id,
            TripInviteLink.role == body.role,
            _usable(now),
        )
    )
    if active is not None:
        raise CodedHTTPException(
            status.HTTP_409_CONFLICT,
            "invite_link_exists",
            "An invite link for this role already exists",
        )
    token = secrets.token_urlsafe(32)
    link = TripInviteLink(
        trip_id=trip_id,
        role=body.role,
        token_hash=hash_token(token),
        created_by_user_id=access.user.id,
        expires_at=now + timedelta(days=body.expires_in_days),
        max_uses=body.max_uses,
    )
    db.add(link)
    await db.commit()
    await db.refresh(link)
    return _created(settings, link, token)


async def list_links(db: AsyncSession, trip_id: uuid.UUID) -> list[InviteLinkOut]:
    now = datetime.now(UTC)
    links = (
        await db.scalars(
            select(TripInviteLink)
            .where(TripInviteLink.trip_id == trip_id, _usable(now))
            .order_by(TripInviteLink.created_at, TripInviteLink.id)
        )
    ).all()
    if not links:
        return []
    rows = await db.execute(
        select(TripMember.joined_via_link_id, User)
        .join(User, User.id == TripMember.user_id)
        .where(
            TripMember.trip_id == trip_id,
            TripMember.joined_via_link_id.in_([link.id for link in links]),
        )
        .order_by(User.email)
    )
    by_link: dict[uuid.UUID, list[InviteLinkMember]] = {}
    for link_id, user in rows.all():
        if link_id is None:
            continue
        by_link.setdefault(link_id, []).append(
            InviteLinkMember(user_id=user.id, email=user.email, display_name=user.display_name)
        )
    return [_out(link, by_link.get(link.id, [])) for link in links]


async def _owned_link(db: AsyncSession, trip_id: uuid.UUID, link_id: uuid.UUID) -> TripInviteLink:
    link = await db.scalar(
        select(TripInviteLink)
        .where(TripInviteLink.id == link_id, TripInviteLink.trip_id == trip_id)
        .with_for_update()
    )
    if link is None:
        raise _not_found()
    return link


async def rotate_link(
    db: AsyncSession, settings: Settings, access: TripAccess, link_id: uuid.UUID
) -> InviteLinkCreated:
    """New token for the same link (role, expiry, max uses and use count stay); the old hash is
    replaced in the same transaction, so the old token stops working at once."""
    await lock_trip(db, access.trip.id)
    link = await _owned_link(db, access.trip.id, link_id)
    if not _is_active(link, datetime.now(UTC)):
        raise _not_found()
    token = secrets.token_urlsafe(32)
    link.token_hash = hash_token(token)
    await db.commit()
    await db.refresh(link)
    return _created(settings, link, token)


async def revoke_link(db: AsyncSession, access: TripAccess, link_id: uuid.UUID) -> None:
    """Idempotent: an already revoked link stays revoked."""
    await lock_trip(db, access.trip.id)
    link = await _owned_link(db, access.trip.id, link_id)
    if link.revoked_at is None:
        link.revoked_at = datetime.now(UTC)
    await db.commit()
