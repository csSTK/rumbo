import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant import service
from rumbo.assistant.schemas import ChatMessageOut, ChatSessionCreate, ChatSessionOut
from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session

router = APIRouter(tags=["assistant"])

Db = Annotated[AsyncSession, Depends(get_session)]
CurrentUser = Annotated[User, Depends(current_user)]


@router.get("/trips/{trip_id}/chat-sessions")
async def list_sessions(trip_id: uuid.UUID, user: CurrentUser, db: Db) -> list[ChatSessionOut]:
    sessions = await service.list_sessions(db, user, trip_id)
    return [ChatSessionOut.model_validate(s) for s in sessions]


@router.post("/trips/{trip_id}/chat-sessions", status_code=status.HTTP_201_CREATED)
async def create_session(
    trip_id: uuid.UUID, body: ChatSessionCreate, user: CurrentUser, db: Db
) -> ChatSessionOut:
    session = await service.create_session(db, user, trip_id, body.title)
    return ChatSessionOut.model_validate(session)


@router.delete("/chat-sessions/{session_id}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_session(session_id: uuid.UUID, user: CurrentUser, db: Db) -> Response:
    session = await service.get_own_session(db, user, session_id)
    await service.delete_session(db, session)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.get("/chat-sessions/{session_id}/messages")
async def list_messages(session_id: uuid.UUID, user: CurrentUser, db: Db) -> list[ChatMessageOut]:
    session = await service.get_own_session(db, user, session_id)
    return [ChatMessageOut.model_validate(m) for m in await service.list_messages(db, session)]
