import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Query, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.db import get_session
from rumbo.integrations.routing import Router, get_router
from rumbo.polls import service
from rumbo.polls.schemas import CloseRequest, PollCreate, PollOut, PollStatus, VoteRequest
from rumbo.trips.access import TripAccess, require_trip_role

router = APIRouter(prefix="/trips/{trip_id}/polls", tags=["polls"])

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]
Route = Annotated[Router, Depends(get_router)]


@router.get("")
async def list_polls(
    access: AnyMember,
    db: Db,
    status: Annotated[PollStatus | None, Query(description="only polls with this status")] = None,
    limit: Annotated[
        int | None,
        Query(ge=1, le=service.MAX_LIST_LIMIT, description="newest N polls; omit for all"),
    ] = None,
) -> list[PollOut]:
    return await service.list_polls(db, access, status, limit)


@router.post("", status_code=status.HTTP_201_CREATED)
async def create_poll(body: PollCreate, access: Editor, db: Db) -> PollOut:
    return await service.create_poll(db, access, body)


@router.get("/{poll_id}")
async def get_poll(poll_id: uuid.UUID, access: AnyMember, db: Db) -> PollOut:
    return await service.get_poll(db, access, poll_id)


@router.delete("/{poll_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_poll(poll_id: uuid.UUID, access: Editor, db: Db) -> Response:
    await service.delete_poll(db, access, poll_id)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.post("/{poll_id}/vote")
async def vote(poll_id: uuid.UUID, body: VoteRequest, access: AnyMember, db: Db) -> PollOut:
    return await service.vote(db, access, poll_id, body.option_id)


@router.delete("/{poll_id}/vote")
async def unvote(poll_id: uuid.UUID, access: AnyMember, db: Db) -> PollOut:
    return await service.unvote(db, access, poll_id)


@router.post("/{poll_id}/close")
async def close_poll(
    poll_id: uuid.UUID, body: CloseRequest, access: Editor, db: Db, routing: Route
) -> PollOut:
    return await service.close_poll(db, access, routing, poll_id, body)
