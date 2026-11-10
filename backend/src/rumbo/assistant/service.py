"""Chat sessions (private per user and trip) and append-only messages."""

import json
import uuid
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import delete, event, func, select, update
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapper, attributes

from rumbo.assistant.models import MESSAGE_ROLES, ChatMessage, ChatSession
from rumbo.auth.models import User
from rumbo.trips.access import get_trip_access

MAX_CONTENT_BYTES = 200 * 1024
_RESOLVED = ("confirmed", "rejected")


class InvalidMessage(ValueError):
    """The message violates role, shape or size rules."""


class ProposalNotPending(Exception):
    """The message has no proposal, or it was already confirmed or rejected."""


class AppendOnlyViolation(Exception):
    """Something other than `proposal_status` was changed on a stored message."""


# Sessions with a chat turn in flight in this process. A turn spans a whole stream (several
# commits), so a row lock cannot cover it; a second concurrent turn would interleave messages
# and could break tool_use/tool_result pairing. One API process is assumed (compose default).
_turns_in_flight: set[uuid.UUID] = set()


def begin_turn(session_id: uuid.UUID) -> None:
    """Mark a turn in flight for the session, or 409 when one already is."""
    if session_id in _turns_in_flight:
        raise HTTPException(
            status.HTTP_409_CONFLICT, "A reply is still being written in this chat. Please wait."
        )
    _turns_in_flight.add(session_id)


def end_turn(session_id: uuid.UUID) -> None:
    """Free the session's slot (idempotent)."""
    _turns_in_flight.discard(session_id)


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Chat session not found")


async def list_sessions(db: AsyncSession, user: User, trip_id: uuid.UUID) -> list[ChatSession]:
    await get_trip_access(db, user, trip_id)
    rows = await db.scalars(
        select(ChatSession)
        .where(ChatSession.trip_id == trip_id, ChatSession.user_id == user.id)
        .order_by(ChatSession.last_message_at.desc(), ChatSession.id)
    )
    return list(rows)


async def create_session(
    db: AsyncSession, user: User, trip_id: uuid.UUID, title: str | None
) -> ChatSession:
    """Any trip member (viewers too) may chat; tool rights are decided per call later."""
    await get_trip_access(db, user, trip_id)
    session = ChatSession(user_id=user.id, trip_id=trip_id, title=title)
    db.add(session)
    await db.commit()
    return session


async def get_own_session(db: AsyncSession, user: User, session_id: uuid.UUID) -> ChatSession:
    """The caller's own session, else 404 (other users', unknown, or trip access lost)."""
    session = await db.get(ChatSession, session_id)
    if session is None or session.user_id != user.id:
        raise _not_found()
    try:
        await get_trip_access(db, user, session.trip_id)
    except HTTPException:
        raise _not_found() from None
    return session


async def delete_session(db: AsyncSession, session: ChatSession) -> None:
    await db.delete(session)  # messages go with it (FK cascade)
    await db.commit()


async def delete_trip_chats(db: AsyncSession, trip_id: uuid.UUID) -> None:
    """Delete every chat session of a trip (all users); messages go with them (FK cascade).
    No commit: the caller (trip soft delete) commits in the same transaction."""
    await db.execute(delete(ChatSession).where(ChatSession.trip_id == trip_id))


async def list_messages(db: AsyncSession, session: ChatSession) -> list[ChatMessage]:
    rows = await db.scalars(
        select(ChatMessage)
        .where(ChatMessage.session_id == session.id)
        .order_by(ChatMessage.position)
    )
    return list(rows)


def _size(value: Any) -> int:
    return len(json.dumps(value, ensure_ascii=False).encode())


def _validate_blocks(content: Any) -> None:
    if (
        not isinstance(content, list)
        or not content
        or not all(isinstance(b, dict) for b in content)
    ):
        raise InvalidMessage("content must be a non-empty list of content blocks")
    if _size(content) > MAX_CONTENT_BYTES:
        raise InvalidMessage("message content is too large")


async def append_message(
    db: AsyncSession,
    session: ChatSession,
    role: str,
    content: list[dict[str, Any]],
    proposal: dict[str, Any] | None = None,
) -> ChatMessage:
    """Add a message to the end of the session and bump `last_message_at`. Flushes, doesn't
    commit. A `proposal` starts as `pending`."""
    if role not in MESSAGE_ROLES:
        raise InvalidMessage(f"unknown role {role!r}")
    _validate_blocks(content)
    if proposal is not None and _size(proposal) > MAX_CONTENT_BYTES:
        raise InvalidMessage("proposal is too large")
    # Serialize appends per session so positions stay contiguous.
    await db.execute(select(ChatSession.id).where(ChatSession.id == session.id).with_for_update())
    last = await db.scalar(
        select(func.max(ChatMessage.position)).where(ChatMessage.session_id == session.id)
    )
    message = ChatMessage(
        session_id=session.id,
        position=(last or 0) + 1,
        role=role,
        content=content,
        proposal=proposal,
        proposal_status="pending" if proposal is not None else None,
    )
    db.add(message)
    session.last_message_at = func.clock_timestamp()
    await db.flush()
    await db.refresh(session, ["last_message_at"])
    return message


async def resolve_proposal(db: AsyncSession, message: ChatMessage, new_status: str) -> None:
    """pending -> confirmed | rejected, exactly once."""
    if new_status not in _RESOLVED:
        raise InvalidMessage("a proposal can only become confirmed or rejected")
    # Conditional UPDATE: a concurrent resolve waits on the row lock, re-checks `pending`
    # and matches nothing, so exactly one caller wins.
    result = await db.execute(
        update(ChatMessage)
        .where(ChatMessage.id == message.id, ChatMessage.proposal_status == "pending")
        .values(proposal_status=new_status)
        .returning(ChatMessage.id)
        .execution_options(synchronize_session=False)
    )
    if result.scalar_one_or_none() is None:
        await db.refresh(message, ["proposal_status"])
        raise ProposalNotPending
    await db.refresh(message, ["proposal_status"])


@event.listens_for(ChatMessage, "before_update")
def _guard_append_only(mapper: Mapper[Any], connection: Connection, target: ChatMessage) -> None:
    state = attributes.instance_state(target)
    for column in mapper.column_attrs:
        if column.key == "proposal_status":
            history = state.attrs[column.key].history
            if history.has_changes() and not (
                history.deleted == ["pending"] and history.added and history.added[0] in _RESOLVED
            ):
                raise AppendOnlyViolation(column.key)
            continue
        if state.attrs[column.key].history.has_changes():
            raise AppendOnlyViolation(column.key)
