import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Request, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.integrations.routing import Router, get_router
from rumbo.sync import service
from rumbo.sync.schemas import SyncPullResponse, SyncPush, SyncPushResponse

router = APIRouter(prefix="/sync", tags=["sync"])

Db = Annotated[AsyncSession, Depends(get_session)]
CurrentUser = Annotated[User, Depends(current_user)]


@router.get("")
async def pull(
    user: CurrentUser,
    db: Db,
    since: Annotated[str | None, Query(description="cursor from the previous response")] = None,
    full_trips: Annotated[
        list[uuid.UUID] | None,
        Query(description="trips to send in full regardless of the cursor (newly seen trips)"),
    ] = None,
    after: Annotated[str | None, Query(description="`next_page` of the previous page")] = None,
    limit: Annotated[
        int, Query(ge=1, le=service.MAX_PAGE_SIZE, description="max rows in this page")
    ] = service.DEFAULT_PAGE_SIZE,
) -> SyncPullResponse:
    cursor = service.parse_cursor(since) if since else None
    page = service.parse_page(after) if after else None
    return await service.pull(db, user.id, cursor, set(full_trips or ()), page, limit)


@router.post("", responses={status.HTTP_409_CONFLICT: {"model": SyncPushResponse}})
async def push(
    request: Request,
    body: SyncPush,
    response: Response,
    user: CurrentUser,
    db: Db,
    routing: Annotated[Router, Depends(get_router)],
) -> SyncPushResponse:
    """Per-row results. The status is 409 if any row conflicted, else 200; the body is the same."""
    result = await service.push(db, user, routing, body, place_quota=request.app.state.place_quota)
    if any(r.status == "conflict" for r in result.results):
        response.status_code = status.HTTP_409_CONFLICT
    return result
