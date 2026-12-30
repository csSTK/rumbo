"""Places an assistant reply refers to, and the 'Add to day' proposal built from them.

The places of a reply are computed from the stored messages (no column): the places found by
`search_places`, `search_nearby`,
`search_accommodation` and `get_day` since the user's message, whose name
appears in the reply text as a whole word. Names and categories are data, never instructions.
"""

import json
import re
import uuid
from dataclasses import dataclass
from typing import Any

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant import service
from rumbo.assistant.models import ChatMessage, ChatSession
from rumbo.assistant.schemas import AddPlaceIn, ChatMessageOut, ChatPlaceOut
from rumbo.assistant.tools.base import ToolContext, ToolError
from rumbo.assistant.tools.proposals import AddStop, ProposeChangesArgs, propose_changes
from rumbo.assistant.tools.travel import travel_results_by_message
from rumbo.auth.models import User
from rumbo.trips import itinerary_service
from rumbo.trips.access import get_trip_access
from rumbo.trips.models import Place

PLACE_TOOLS = frozenset({"search_places", "search_nearby", "search_accommodation", "get_day"})


@dataclass(frozen=True)
class _Found:
    place_id: uuid.UUID
    name: str
    category: str | None


def _uuid(value: Any) -> uuid.UUID | None:
    try:
        return uuid.UUID(value) if isinstance(value, str) else None
    except ValueError:
        return None


def _found(tool: str, data: Any) -> list[_Found]:
    """Place entries of one tool result (the fields each tool returns)."""
    out: list[_Found] = []
    if not isinstance(data, dict):
        return out
    if tool == "get_day":
        for stop in data.get("stops") or []:
            place = stop.get("place") if isinstance(stop, dict) else None
            if isinstance(place, dict) and (pid := _uuid(place.get("id"))) and place.get("name"):
                out.append(_Found(pid, str(place["name"]), None))
        return out
    for item in data.get("places") or []:
        if not isinstance(item, dict) or not item.get("name"):
            continue
        if pid := _uuid(item.get("place_id")):
            category = item.get("category") or item.get("kind")
            out.append(_Found(pid, str(item["name"]), str(category) if category else None))
    return out


def _result_data(content: Any) -> Any:
    if not isinstance(content, str):
        return None
    body = content.removeprefix("<tool_data>").removesuffix("</tool_data>")
    try:
        return json.loads(body)
    except ValueError:
        return None


def _text(message: ChatMessage) -> str:
    return " ".join(
        str(b.get("text", ""))
        for b in message.content
        if isinstance(b, dict) and b["type"] == "text"
    )


def _mentioned(name: str, text: str) -> bool:
    return re.search(rf"(?<!\w){re.escape(name)}(?!\w)", text, re.IGNORECASE) is not None


def _candidates(messages: list[ChatMessage]) -> dict[uuid.UUID, list[_Found]]:
    """Per final assistant reply (no tool call, no proposal): the places of its turn whose name
    it mentions, in the order the tools found them."""
    out: dict[uuid.UUID, list[_Found]] = {}
    tool_names: dict[str, str] = {}
    turn: dict[uuid.UUID, _Found] = {}
    for m in messages:
        if m.role == "user":
            tool_names, turn = {}, {}
        elif m.role == "tool":
            for block in m.content:
                if block.get("type") != "tool_result" or block.get("is_error"):
                    continue
                tool = tool_names.get(str(block.get("tool_use_id")))
                if tool in PLACE_TOOLS:
                    for f in _found(tool, _result_data(block.get("content"))):
                        turn.setdefault(f.place_id, f)
        else:
            uses = [b for b in m.content if b.get("type") == "tool_use"]
            for b in uses:
                tool_names[str(b.get("id"))] = str(b.get("name"))
            if not uses and m.proposal is None and turn:
                text = _text(m)
                hits = [f for f in turn.values() if _mentioned(f.name, text)]
                if hits:
                    out[m.id] = hits
    return out


async def _places(
    db: AsyncSession, messages: list[ChatMessage], only: set[uuid.UUID] | None = None
) -> dict[uuid.UUID, list[ChatPlaceOut]]:
    found = {
        mid: hits for mid, hits in _candidates(messages).items() if only is None or mid in only
    }
    ids = {f.place_id for hits in found.values() for f in hits}
    if not ids:
        return {}
    rows = {
        p.id: p
        for p in await db.scalars(
            select(Place).where(Place.id.in_(ids), Place.deleted_at.is_(None))
        )
    }
    return {
        mid: [
            ChatPlaceOut(
                place_id=f.place_id,
                name=f.name,
                category=rows[f.place_id].category or f.category,
                lat=rows[f.place_id].location[1],
                lon=rows[f.place_id].location[0],
                opening_hours=rows[f.place_id].opening_hours,
            )
            for f in hits
            if f.place_id in rows
        ]
        for mid, hits in found.items()
    }


async def message_outs(
    db: AsyncSession, messages: list[ChatMessage], only: set[uuid.UUID] | None = None
) -> list[ChatMessageOut]:
    """`ChatMessageOut` for the given (complete, ordered) session messages, with places."""
    places = await _places(db, messages, only)
    travel = travel_results_by_message(messages)
    return [
        ChatMessageOut.model_validate(m).model_copy(
            update={"places": places.get(m.id, []), "travel_results": travel.get(m.id, [])}
        )
        for m in messages
    ]


async def places_for_event(
    db: AsyncSession, session: ChatSession, message_id: uuid.UUID
) -> list[dict[str, Any]]:
    messages = await service.list_messages(db, session)
    placed = await _places(db, messages, {message_id})
    return [p.model_dump(mode="json") for p in placed.get(message_id, [])]


async def travel_for_event(
    db: AsyncSession, session: ChatSession, message_id: uuid.UUID
) -> list[dict[str, Any]]:
    messages = await service.list_messages(db, session)
    found = travel_results_by_message(messages).get(message_id, [])
    return [t.model_dump(mode="json", by_alias=True) for t in found]


class _NoGeocoder:
    """The proposal validation needs no place search; a call would be a bug."""

    async def search(self, *args: Any, **kwargs: Any) -> list[Any]:
        raise RuntimeError("no geocoding while building an add-place proposal")


def _unprocessable(detail: str) -> HTTPException:
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail)


async def _refuse_while_turn_runs(
    db: AsyncSession, session_id: uuid.UUID, *, lock: bool = False
) -> None:
    query = (
        select(ChatSession)
        .where(ChatSession.id == session_id)
        .execution_options(populate_existing=True)  # the lease changes under a long-lived object
    )
    session = await db.scalar(query.with_for_update() if lock else query)
    if session is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Chat session not found")
    if service.turn_running(session):
        raise HTTPException(
            status.HTTP_409_CONFLICT, "A reply is still being written in this chat. Please wait."
        )


async def add_place_proposal(
    db: AsyncSession, user: User, message_id: uuid.UUID, body: AddPlaceIn
) -> ChatMessageOut:
    """A pending proposal with one `add_stop` op per place, in order. Nothing is written to the
    itinerary; confirm applies it. No LLM call."""
    message = await db.get(ChatMessage, message_id)
    if message is None or message.role != "assistant":
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Chat message not found")
    session = await service.get_own_session(db, user, message.session_id)  # 404 unless owner
    access = await get_trip_access(db, user, session.trip_id, "editor")  # 403 for viewers
    await _refuse_while_turn_runs(db, session.id)  # early, cheap rejection
    messages = await service.list_messages(db, session)
    shown = {p.place_id: p for p in (await _places(db, messages, {message.id})).get(message.id, [])}
    if len(set(body.place_ids)) != len(body.place_ids):
        raise _unprocessable("place_ids: duplicates")
    if not set(body.place_ids) <= set(shown):
        raise _unprocessable("place_ids: not places of this message")
    if body.day_id not in {d.id for d in await itinerary_service.list_days(db, access.trip.id)}:
        raise _unprocessable("day_id: not a day of this trip")
    ctx = ToolContext(
        db=db, access=access, geocoder=_NoGeocoder(), known_place_ids=set(body.place_ids)
    )
    ops = [AddStop(op="add_stop", day_id=body.day_id, place_id=pid) for pid in body.place_ids]
    try:
        output = await propose_changes(ctx, ProposeChangesArgs(summary="-", ops=ops))
    except ToolError:  # the day was checked above, so a place no longer fits
        raise _unprocessable("place_ids: a place cannot be added") from None
    stored = output.proposal
    if stored is None:
        raise _unprocessable("no proposal")
    # No server-written prose: the client renders `summary_code` + `summary_params` (i18n).
    proposal = {
        **stored,
        "summary": "",
        "summary_code": "add_places",
        "summary_params": {"count": len(ops)},
    }
    # Fixed, name-free text: this block is replayed to the model as an assistant turn, and
    # place names are provider data. The UI renders from `summary_code` and `display`.
    text = f"Proposed adding {len(ops)} place(s) to a day."
    # Lock the session row and re-check the lease right before the append: a turn that claimed
    # it since the first check is refused, and one claiming later waits for this commit (its
    # claim updates the same row), so the messages never interleave.
    await _refuse_while_turn_runs(db, session.id, lock=True)
    new = await service.append_message(
        db, session, "assistant", [{"type": "text", "text": text}], proposal=proposal
    )
    await db.commit()
    return ChatMessageOut.model_validate(new)
