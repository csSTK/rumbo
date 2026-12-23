import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.client_ip import client_limit_key
from rumbo.common.db import get_session
from rumbo.common.ratelimit import RateLimiter
from rumbo.config import Settings, get_settings
from rumbo.integrations.routing import Router, get_router
from rumbo.trips import sharing
from rumbo.trips.access import TripAccess, require_trip_role
from rumbo.trips.schemas import TripOut
from rumbo.trips.sharing_schemas import (
    CopyRequest,
    SharedTripOut,
    ShareLinkCreate,
    ShareLinkOut,
    ShareLinkStatus,
    ShareLinkUpdate,
)

# Owner-only management of a trip's link (non-members 404, editors/viewers 403).
router = APIRouter(prefix="/trips/{trip_id}/share-link", tags=["sharing"])
# Anonymous read and signed-in copy. The public GET sets no cookie and needs no session/CSRF.
shared_router = APIRouter(prefix="/shared", tags=["sharing"])

Db = Annotated[AsyncSession, Depends(get_session)]
Owner = Annotated[TripAccess, Depends(require_trip_role("owner"))]

_RATE_WINDOW_SECONDS = 60.0


def _rate_limit(request: Request, settings: Annotated[Settings, Depends(get_settings)]) -> None:
    """Per client IP; unknown tokens count too, so tokens cannot be guessed at speed."""
    state = request.app.state
    if not hasattr(state, "share_limiter"):
        state.share_limiter = RateLimiter(settings.share_rate_limit, _RATE_WINDOW_SECONDS)
    if not state.share_limiter.allow(client_limit_key(request, settings)):
        raise HTTPException(
            status.HTTP_429_TOO_MANY_REQUESTS,
            "Too many requests",
            headers={"Retry-After": str(int(_RATE_WINDOW_SECONDS))},
        )


@router.get("")
async def get_share_link_status(trip_id: uuid.UUID, access: Owner, db: Db) -> ShareLinkStatus:
    return await sharing.link_status(db, access)


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_share_link(
    trip_id: uuid.UUID, access: Owner, db: Db, body: ShareLinkCreate | None = None
) -> ShareLinkOut:
    body = body or ShareLinkCreate()
    return await sharing.create_link(db, access, body.include_origin, body.include_wishlist)


@router.patch("")
async def update_share_link(
    trip_id: uuid.UUID, body: ShareLinkUpdate, access: Owner, db: Db
) -> ShareLinkStatus:
    return await sharing.set_link_options(db, access, body.include_origin, body.include_wishlist)


@router.delete("", status_code=status.HTTP_204_NO_CONTENT)
async def revoke_share_link(trip_id: uuid.UUID, access: Owner, db: Db) -> Response:
    await sharing.revoke_link(db, access)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@shared_router.get("/{token}", dependencies=[Depends(_rate_limit)])
async def get_shared_trip(token: str, db: Db) -> SharedTripOut:
    trip, include_origin, _ = await sharing.resolve_link(db, token)
    return await sharing.shared_view(db, trip, include_origin)


@shared_router.post(
    "/{token}/copy", status_code=status.HTTP_201_CREATED, dependencies=[Depends(_rate_limit)]
)
async def copy_shared_trip(
    token: str,
    body: CopyRequest,
    user: Annotated[User, Depends(current_user)],
    db: Db,
    routing: Annotated[Router, Depends(get_router)],
) -> TripOut:
    return await sharing.copy_trip(db, user, routing, token, body.start_date)
