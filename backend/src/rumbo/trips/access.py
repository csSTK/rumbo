"""Membership and role checks. Reused by every trip-scoped endpoint (trips, days, stops, ...).

Non-members (and deleted or unknown trips) get 404 so trip ids cannot be probed; members
without the needed role get 403.
"""

import uuid
from dataclasses import dataclass
from typing import Annotated

from fastapi import Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.trips.models import Trip, TripMember

ROLE_RANK = {"viewer": 0, "editor": 1, "owner": 2}


@dataclass(frozen=True)
class TripAccess:
    trip: Trip
    user: User
    role: str


def not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Trip not found")


async def get_trip_access(
    db: AsyncSession, user: User, trip_id: uuid.UUID, min_role: str = "viewer"
) -> TripAccess:
    """The trip with the user's role, or 404 (not a member) / 403 (role below `min_role`)."""
    membership = await db.get(TripMember, (trip_id, user.id))
    if membership is None:
        raise not_found()
    trip = await db.get(Trip, trip_id)
    if trip is None or trip.deleted_at is not None:
        raise not_found()
    if ROLE_RANK[membership.role] < ROLE_RANK[min_role]:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Not allowed for your role")
    return TripAccess(trip=trip, user=user, role=membership.role)


def require_trip_role(min_role: str = "viewer"):  # type: ignore[no-untyped-def]
    """FastAPI dependency factory for routes with a `trip_id` path parameter."""

    async def dependency(
        trip_id: uuid.UUID,
        user: Annotated[User, Depends(current_user)],
        db: Annotated[AsyncSession, Depends(get_session)],
    ) -> TripAccess:
        return await get_trip_access(db, user, trip_id, min_role)

    return dependency
