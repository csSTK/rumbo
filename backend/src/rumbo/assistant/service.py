"""Chat sessions (private per user and trip) and append-only messages."""

import asyncio
import json
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import anyio
from fastapi import HTTPException, status
from sqlalchemy import delete, event, func, or_, select, update
from sqlalchemy.engine import Connection
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapper, attributes

from rumbo.assistant.models import MESSAGE_ROLES, ChatMessage, ChatSession
from rumbo.auth.models import User
from rumbo.trips.access import get_trip_access

MAX_CONTENT_BYTES = 200 * 1024
_RESOLVED = ("confirmed", "rejected")
MAX_AUTO_TITLE_CHARS = 60


class InvalidMessage(ValueError):
    """The message violates role, shape or size rules."""


class ProposalNotPending(Exception):
    """The message has no proposal, or it was already confirmed or rejected."""


class AppendOnlyViolation(Exception):
    """Something other than `proposal_status` (and `proposal_applied` with it) was changed on a
    stored message."""


# A turn spans a whole stream (several commits), so a row lock cannot cover it; a second
# concurrent turn would interleave messages and break tool_use/tool_result pairing. The claim is
# a lease column on the session row, so it holds across API processes. A lease older than this
# is a crashed turn and may be taken over.
TURN_LEASE = timedelta(minutes=10)


def turn_running(session: ChatSession) -> bool:
    """Whether the session's turn lease is held and not yet expired (a reply is being written)."""
    started = session.turn_started_at
    return started is not None and started > datetime.now(UTC) - TURN_LEASE


async def begin_turn(db: AsyncSession, session_id: uuid.UUID) -> uuid.UUID:
    """Claim the session's turn lease (committed at once) and return its token, or 409 when a
    turn is in flight. Only `end_turn` with this token releases it."""
    token = uuid.uuid4()
    claimed = await db.execute(
        update(ChatSession)
        .where(
            ChatSession.id == session_id,
            or_(
                ChatSession.turn_started_at.is_(None),
                ChatSession.turn_started_at < func.now() - TURN_LEASE,
            ),
        )
        .values(turn_started_at=func.now(), turn_token=token)
        .returning(ChatSession.id)
        .execution_options(synchronize_session=False)
    )
    won = claimed.scalar_one_or_none() is not None
    await db.commit()
    if not won:
        raise HTTPException(
            status.HTTP_409_CONFLICT, "A reply is still being written in this chat. Please wait."
        )
    return token


async def _release(db: AsyncSession, session_id: uuid.UUID, token: uuid.UUID) -> None:
    for attempt in (1, 2):
        try:
            await db.execute(
                update(ChatSession)
                .where(ChatSession.id == session_id, ChatSession.turn_token == token)
                .values(turn_started_at=None, turn_token=None)
                .execution_options(synchronize_session=False)
            )
            await db.commit()
            return
        except Exception:
            await db.rollback()  # a failed turn can leave the transaction aborted
            if attempt == 2:
                raise


async def end_turn(db: AsyncSession, session_id: uuid.UUID, token: uuid.UUID) -> None:
    """Release the lease taken with `token` (idempotent; a lease since taken by another turn is
    left alone). Shielded, so a cancelled stream still frees the session."""
    task = asyncio.ensure_future(_release(db, session_id, token))
    # The anyio shield keeps a response task group's level-triggered cancel (client disconnect)
    # from interrupting the wait; asyncio.shield keeps a plain task.cancel() from stopping the
    # release itself.
    with anyio.CancelScope(shield=True):
        await asyncio.shield(task)


def _not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Chat session not found")


async def list_sessions(db: AsyncSession, user: User, trip_id: uuid.UUID) -> list[ChatSession]:
    await get_trip_access(db, user, trip_id)
    rows = await db.scalars(
        select(ChatSession)
        .where(ChatSession.trip_id == trip_id, ChatSession.user_id == user.id)
        .order_by(ChatSession.last_message_at.desc(), ChatSession.id)
        .execution_options(populate_existing=True)  # the lease changes under a long-lived session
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


async def rename_session(db: AsyncSession, session: ChatSession, title: str) -> None:
    session.title = title  # `last_message_at` is left alone, so the list order stays
    await db.commit()


def _auto_title(content: list[dict[str, Any]]) -> str | None:
    """A chat title from a message's text: whitespace collapsed, cut at a word where possible."""
    text = " ".join(" ".join(b.get("text", "") for b in content if b.get("type") == "text").split())
    if len(text) > MAX_AUTO_TITLE_CHARS:
        head = text[: MAX_AUTO_TITLE_CHARS + 1]  # one more: a word may end right at the limit
        text = head.rsplit(" ", 1)[0] if " " in head else text[:MAX_AUTO_TITLE_CHARS]
    return text or None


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


# Block types the server writes: text, the tool loop (tool_use, tool_result), provider-specific
# parts that go back unchanged (opaque) and the cut-off marker of a truncated reply. Anything
# else (image, document, a client-made marker) is refused.
ALLOWED_BLOCK_TYPES = frozenset({"text", "tool_use", "tool_result", "opaque", "cut_off"})


def _validate_blocks(content: Any) -> None:
    if (
        not isinstance(content, list)
        or not content
        or not all(isinstance(b, dict) for b in content)
    ):
        raise InvalidMessage("content must be a non-empty list of content blocks")
    for block in content:
        block_type = block.get("type")
        if not isinstance(block_type, str) or block_type not in ALLOWED_BLOCK_TYPES:
            raise InvalidMessage("unknown content block type")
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
    commit. A `proposal` starts as `pending`. A first message from the user titles an untitled
    session."""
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
    if role == "user" and message.position == 1:
        # Conditional in SQL: a rename that happened since `session` was loaded must win.
        await db.execute(
            update(ChatSession)
            .where(ChatSession.id == session.id, ChatSession.title.is_(None))
            .values(title=_auto_title(content))
            .execution_options(synchronize_session=False)
        )
    await db.refresh(session, ["last_message_at", "title"])
    return message


async def record_applied(db: AsyncSession, message: ChatMessage, applied: dict[str, Any]) -> None:
    """Store what a confirm applied, once: only on a confirmed message that has none yet. Written
    with a Core update (like `resolve_proposal`) in the confirm's transaction; after the commit of
    an add_expense or set_lodging write that has already committed on its own path: apply.py calls
    `lodgings_service` with its default `commit=True` for set_lodging, so that proposal stays the
    only op (the single-op rule), and add_expense commits itself the same way."""
    result = await db.execute(
        update(ChatMessage)
        .where(
            ChatMessage.id == message.id,
            ChatMessage.proposal_status == "confirmed",
            ChatMessage.proposal_applied.is_(None),
        )
        .values(proposal_applied=applied)
        .returning(ChatMessage.id)
        .execution_options(synchronize_session=False)
    )
    if result.scalar_one_or_none() is None:
        raise InvalidMessage("proposal_applied is set once, on a confirmed proposal")
    await db.refresh(message, ["proposal_applied"])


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
    status_history = state.attrs["proposal_status"].history
    confirming = status_history.deleted == ["pending"] and status_history.added == ["confirmed"]
    for column in mapper.column_attrs:
        if column.key == "proposal_status":
            if status_history.has_changes() and not (
                status_history.deleted == ["pending"]
                and status_history.added
                and status_history.added[0] in _RESOLVED
            ):
                raise AppendOnlyViolation(column.key)
            continue
        if column.key == "proposal_applied":
            # Only set together with pending -> confirmed, and only from NULL.
            history = state.attrs[column.key].history
            if history.has_changes() and not (confirming and not any(history.deleted or [])):
                raise AppendOnlyViolation(column.key)
            continue
        if state.attrs[column.key].history.has_changes():
            raise AppendOnlyViolation(column.key)
