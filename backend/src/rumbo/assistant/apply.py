"""Confirm / reject of a stored proposal. The only place where chat changes the itinerary.

Confirm re-validates every op against the CURRENT trip (the trip may have changed since the
model proposed), then applies all ops through the itinerary services in one transaction: all
or nothing. A proposal that no longer fits is marked `rejected` (stale) and answered with 409;
the user asks the assistant again.
"""

import json
import logging
import uuid
from collections.abc import Iterable
from typing import Any

from fastapi import HTTPException, status
from pydantic import TypeAdapter, ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.assistant import service, undo
from rumbo.assistant.models import ChatMessage, ChatSession
from rumbo.assistant.schemas import ProposalApplied
from rumbo.assistant.tools.proposals import (
    AddChecklistItems,
    AddExpense,
    AddStay,
    AddStop,
    AddTransport,
    MoveStop,
    Op,
    RemoveStop,
    RenameDay,
    SetLodging,
    SetStayNights,
    TransportProblem,
    dedupe_items,
    doomed_days,
    doomed_targets,
    expense_problem,
    live_titles,
    lodging_problem,
    mixes_skeleton,
    plan_stays,
    plan_transport,
    stay_place_problem,
    transport_display,
)
from rumbo.auth.models import User
from rumbo.bookings import service as bookings_service
from rumbo.bookings.schemas import BookingCreate
from rumbo.budget import service as budget_service
from rumbo.budget.schemas import ExpenseCreate
from rumbo.checklist import service as checklist_service
from rumbo.checklist.schemas import ChecklistItemCreate
from rumbo.integrations.routing import Router
from rumbo.trips import itinerary_service, legs, lodgings_service, stays_service
from rumbo.trips import places as places_service
from rumbo.trips.access import TripAccess, get_trip_access
from rumbo.trips.itinerary_schemas import (
    DayUpdate,
    LodgingCreate,
    LodgingUpdate,
    StayCreate,
    StayUpdate,
    StopCreate,
    StopUpdate,
)
from rumbo.trips.models import Place

logger = logging.getLogger(__name__)

_OPS = TypeAdapter(list[Op])
_TRANSPORT_COMPARED = ("from_place_id", "to_place_id", "starts_at", "ends_at")
STALE_MESSAGE = "The trip changed since this proposal was made, so it was not applied."


class StaleProposal(Exception):
    """An op no longer fits the current trip."""


def _collect_place_ids(node: Any, found: set[uuid.UUID]) -> None:
    """`place_id` values (and ids of `places`/`place` objects) from a tool result's JSON."""
    if isinstance(node, dict):
        for key, value in node.items():
            if key == "place_id" and isinstance(value, str):
                try:
                    found.add(uuid.UUID(value))
                except ValueError:
                    pass
            _collect_place_ids(value, found)
    elif isinstance(node, list):
        for item in node:
            _collect_place_ids(item, found)


def place_ids_in_tool_results(messages: Iterable[ChatMessage]) -> set[uuid.UUID]:
    """Place ids from this session's tool results (structured `place_id` fields only): the
    place ids the model may use in a proposal."""
    found: set[uuid.UUID] = set()
    for m in messages:
        if m.role != "tool":
            continue
        for block in m.content:
            content = block.get("content")
            if block.get("type") != "tool_result" or not isinstance(content, str):
                continue
            body = content.removeprefix("<tool_data>").removesuffix("</tool_data>")
            try:
                _collect_place_ids(json.loads(body), found)
            except ValueError:
                continue
    return found


async def _validate_stays(
    db: AsyncSession,
    access: TripAccess,
    ops: list[Any],
    trip_places: set[uuid.UUID],
    known_place_ids: set[uuid.UUID],
    shown: list[Any],
) -> int:
    """add_stay ops: places usable now and the same days as when the card was shown. Returns how
    many days they append (the trip's end date moves, which add_transport dates may use)."""
    stay_places = {s.place_id for s in await stays_service.list_stays(db, access.trip.id)}
    adds = [op for op in ops if isinstance(op, AddStay)]
    for op in adds:
        if stay_place_problem(op, trip_places | stay_places, known_place_ids):
            raise StaleProposal
        if not await places_service.usable_in_trip(db, access.trip.id, op.place_id):
            raise StaleProposal
    planned = [
        {k: v for k, v in (d.get("params") or {}).items() if k in ("first", "last", "appended")}
        for d in shown
        if isinstance(d, dict) and d.get("code") == "add_stay"
    ]
    plans = await plan_stays(db, access, adds)
    if planned != plans:
        raise StaleProposal
    return sum(p["appended"] for p in plans)


async def _validate_transport(
    db: AsyncSession, access: TripAccess, ops: list[Any], appended: int, shown: list[Any]
) -> None:
    """add_transport ops: endpoints, times and trip dates still fit, and they resolve to the
    same places and instants as when the card was shown."""
    stored = [
        {k: (d.get("params") or {}).get(k) for k in _TRANSPORT_COMPARED}
        for d in shown
        if isinstance(d, dict) and d.get("code") == "add_transport"
    ]
    fresh = []
    for index, op in enumerate(ops):
        if not isinstance(op, AddTransport):
            continue
        if (op.note is not None) != op.estimated:
            raise StaleProposal
        try:
            plan = await plan_transport(db, access, ops, index, appended)
        except TransportProblem:
            raise StaleProposal from None
        params = transport_display(op, plan)["params"]
        fresh.append({k: params.get(k) for k in _TRANSPORT_COMPARED})
    if stored != fresh:
        raise StaleProposal


def _shown_params(item: Any) -> dict[str, Any] | None:
    params = item.get("params") if isinstance(item, dict) else None
    return params if isinstance(params, dict) else None


def _left_removed_day(
    params: dict[str, Any] | None, day_id: uuid.UUID, doomed: set[uuid.UUID]
) -> bool:
    """True when the card showed the op's stop on a removed day and it is no longer on one."""
    return params is not None and "shrink_op" in params and day_id not in doomed


async def _validate(
    db: AsyncSession,
    trip_id: uuid.UUID,
    ops: list[Any],
    known_place_ids: set[uuid.UUID],
    user_id: uuid.UUID,
    access: TripAccess,
    shown: list[Any] | None = None,
) -> None:
    days = {d.id: d for d in await itinerary_service.list_days(db, trip_id)}
    stops = {s.id: s for d in days.values() for s in d.stops}
    trip_places = {s.place_id for s in stops.values()}
    touched: set[uuid.UUID] = set()
    stay_rows = {s.id: s for s in await stays_service.list_stays(db, trip_id)}
    stay_ids = set(stay_rows)
    # A shrink soft-deletes the stay's last days: no op may target them (stale).
    doomed = doomed_days(days.values(), ops)
    if doomed_targets(ops, stops, doomed):
        raise StaleProposal
    stay_touched: set[uuid.UUID] = set()
    if mixes_skeleton(ops):
        raise StaleProposal
    appended = 0
    if any(isinstance(op, AddStay) for op in ops):
        appended = await _validate_stays(db, access, ops, trip_places, known_place_ids, shown or [])
    if any(isinstance(op, AddTransport) for op in ops):
        await _validate_transport(db, access, ops, appended, shown or [])
    if any(isinstance(op, SetLodging) for op in ops) and len(ops) != 1:
        raise StaleProposal  # kept consciously: set_lodging runs alone
    if any(isinstance(op, AddExpense) for op in ops) and len(ops) != 1:
        raise StaleProposal  # the budget service commits itself: it only runs alone
    # The card's per-op texts, when they line up with the ops (older proposals may lack them).
    shown_ops: list[Any] = list(shown) if shown is not None and len(shown) == len(ops) else []
    for op_index, op in enumerate(ops):
        shown_params = _shown_params(shown_ops[op_index]) if shown_ops else None
        match op:
            case AddExpense():
                if await expense_problem(db, trip_id, op, op.paid_by_user_id or user_id):
                    raise StaleProposal
            case SetLodging():
                lodgings = {x.id: x for x in await lodgings_service.list_lodgings(db, trip_id)}
                allowed = {s.place_id for s in stops.values()}
                allowed |= {x.place_id for x in lodgings.values()} | known_place_ids
                if lodging_problem(op, days, lodgings, allowed) is not None:
                    raise StaleProposal
                # A removal shown for one place must not delete whatever the row holds now.
                # Compare the place id when the card carries it, else the name (old proposals).
                if op.remove and shown_params is not None:
                    live_place = lodgings[op.lodging_id].place  # type: ignore[index]
                    if "place_id" in shown_params:
                        if shown_params["place_id"] != str(live_place.id):
                            raise StaleProposal
                    elif "name" in shown_params and live_place.name != shown_params["name"]:
                        raise StaleProposal
            case AddStay() | AddTransport():
                pass  # checked above (`_validate_stays`, `_validate_transport`)
            case SetStayNights():
                if op.stay_id not in stay_ids or op.stay_id in stay_touched:
                    raise StaleProposal
                stay_touched.add(op.stay_id)
                live = stay_rows[op.stay_id].nights
                gone = doomed_days(days.values(), [op])
                if shown_params is not None and "old" in shown_params:
                    if shown_params["old"] != live:
                        raise StaleProposal  # the stay changed since the card was shown
                elif op.nights < live or gone:
                    raise StaleProposal  # nothing shown to compare: never shrink blindly
                # A card that announced no removal must not remove days.
                if gone and shown_ops and shown_ops[op_index].get("code") == "set_stay_nights":
                    raise StaleProposal
                # A card that lists the stops of the removed days must list all they hold now.
                # (Older proposals have no list: their card said the stops are removed.)
                if shown_params is not None and "listed_stops" in shown_params:
                    held = {str(s.id) for s in stops.values() if s.day_id in gone}
                    if not held <= set(shown_params["listed_stops"]):
                        raise StaleProposal
            case AddStop():
                if op.day_id not in days:
                    raise StaleProposal
                if op.place_id not in trip_places and op.place_id not in known_place_ids:
                    raise StaleProposal
                place = await db.scalar(
                    select(Place.id).where(Place.id == op.place_id, Place.deleted_at.is_(None))
                )
                if place is None:
                    raise StaleProposal
            case MoveStop():
                if op.stop_id not in stops or op.stop_id in touched:
                    raise StaleProposal
                touched.add(op.stop_id)
                if op.day_id is not None and op.day_id not in days:
                    raise StaleProposal
                if _left_removed_day(shown_params, stops[op.stop_id].day_id, doomed):
                    raise StaleProposal
            case RemoveStop():
                if op.stop_id not in stops or op.stop_id in touched:
                    raise StaleProposal
                touched.add(op.stop_id)
                if _left_removed_day(shown_params, stops[op.stop_id].day_id, doomed):
                    raise StaleProposal
            case RenameDay():
                if op.day_id not in days:
                    raise StaleProposal
            case AddChecklistItems():
                pass  # duplicates are skipped when applied


async def _apply_ops(
    db: AsyncSession, access: TripAccess, ops: list[Any], created: undo.Created | None = None
) -> None:
    created = created or undo.Created()
    # Nights changes go last: stops must be off a stay's last days before a shrink deletes them.
    for index, op in sorted(enumerate(ops), key=lambda p: isinstance(p[1], SetStayNights)):
        match op:
            case AddStay():
                await stays_service.create_stay(
                    db,
                    access,
                    None,
                    StayCreate(**op.model_dump(exclude={"op"}, exclude_none=True)),
                    fill_stayless=True,
                    commit=False,
                )
            case AddTransport():
                try:  # the stays above already moved the trip's end date
                    plan = await plan_transport(db, access, ops, index, 0)
                except TransportProblem:
                    raise HTTPException(status.HTTP_409_CONFLICT, STALE_MESSAGE) from None
                await bookings_service.add_booking(
                    db,
                    access,
                    BookingCreate(
                        type=op.mode,
                        provider=op.carrier,
                        starts_at=plan.starts_at,
                        ends_at=plan.ends_at,
                        start_place_id=plan.from_place.id,
                        end_place_id=plan.to_place.id,
                        details={"note": op.note} if op.note else {},
                    ),
                    assistant=True,
                )
            case SetStayNights():
                await stays_service.update_stay(
                    db, access, None, op.stay_id, StayUpdate(nights=op.nights), commit=False
                )
            case AddStop():
                fields = op.model_dump(
                    exclude_none=True, include={"place_id", "kind", "position", "duration_minutes"}
                )
                stop = await itinerary_service.create_stop(
                    db, access, None, op.day_id, StopCreate(**fields), commit=False
                )
                created.add(index, stop.id)
            case MoveStop():
                fields = op.model_dump(exclude_none=True, include={"day_id", "position"})
                await itinerary_service.update_stop(
                    db, access, None, op.stop_id, StopUpdate(**fields), commit=False
                )
            case RemoveStop():
                await itinerary_service.delete_stop(db, access, None, op.stop_id, commit=False)
            case RenameDay():
                await itinerary_service.update_day(
                    db, access, None, op.day_id, DayUpdate(title=op.title), commit=False
                )
            case SetLodging():
                # Commits by itself (see `_validate`: always the only op of its proposal); any
                # failure raises before that commit and the caller rolls everything back.
                if op.remove and op.lodging_id is not None:
                    await lodgings_service.delete_lodging(db, access, op.lodging_id)
                elif op.lodging_id is not None:
                    await lodgings_service.update_lodging(
                        db,
                        access,
                        op.lodging_id,
                        LodgingUpdate.model_validate(
                            op.model_dump(include={"place_id", "day_ids"})
                        ),
                    )
                else:
                    lodging = await lodgings_service.create_lodging(
                        db,
                        access,
                        LodgingCreate.model_validate(
                            op.model_dump(include={"place_id", "day_ids"})
                        ),
                    )
                    created.add(index, lodging.id)
            case AddExpense():
                # Commits by itself (see `_validate`: always the only op of its proposal).
                expense = await budget_service.create_expense(
                    db, access, ExpenseCreate.model_validate(op.model_dump(exclude={"op"}))
                )
                created.add(index, expense.id)
            case AddChecklistItems():
                fresh, _ = dedupe_items(
                    op.items, await live_titles(db, access.trip.id, access.user.id)
                )
                for item in fresh:
                    row = await checklist_service.create_item(
                        db,
                        access,
                        ChecklistItemCreate(
                            title=item.title, category=item.category, quantity=item.quantity
                        ),
                        commit=False,
                    )
                    created.add(index, row.id)


async def _load_pending(
    db: AsyncSession, user: User, message_id: uuid.UUID
) -> tuple[ChatMessage, ChatSession]:
    message = await db.get(ChatMessage, message_id)
    if message is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Chat message not found")
    session = await service.get_own_session(db, user, message.session_id)  # 404 unless owner
    if message.proposal is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Chat message not found")
    if message.proposal_status != "pending":
        raise HTTPException(status.HTTP_409_CONFLICT, "This proposal was already answered.")
    return message, session


async def _reject_stale(db: AsyncSession, message: ChatMessage) -> HTTPException:
    try:
        await service.resolve_proposal(db, message, "rejected")
        await db.commit()
    except service.ProposalNotPending:
        await db.rollback()
    return HTTPException(status.HTTP_409_CONFLICT, STALE_MESSAGE)


async def reject(db: AsyncSession, user: User, message_id: uuid.UUID) -> ChatMessage:
    message, session = await _load_pending(db, user, message_id)
    await get_trip_access(db, user, session.trip_id)  # still a member
    try:
        await service.resolve_proposal(db, message, "rejected")
    except service.ProposalNotPending:
        raise HTTPException(
            status.HTTP_409_CONFLICT, "This proposal was already answered."
        ) from None
    await db.commit()
    return message


def _select_ops(stored_ops: Any, op_indexes: list[int] | None) -> list[int]:
    """The proposal's op indexes to apply, ascending: all, or the requested subset (422 when an
    index is out of range)."""
    count = len(stored_ops) if isinstance(stored_ops, list) else 0
    if op_indexes is None:
        return list(range(count))
    if any(i >= count for i in op_indexes):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, "op_indexes out of range")
    return sorted(op_indexes)


async def load_ops(
    db: AsyncSession,
    session: ChatSession,
    access: TripAccess,
    user: User,
    message: ChatMessage,
    indexes: list[int],
) -> list[Any]:
    """The stored ops at `indexes`, parsed and validated against the CURRENT trip. Raises
    StaleProposal or ValidationError when they no longer fit. Shared by confirm and preview."""
    proposal = message.proposal or {}
    stored_ops = proposal.get("ops")
    if not isinstance(stored_ops, list):
        raise StaleProposal
    # `label` is display text added by the tool; the ops themselves are strict.
    # An index that names nothing or a non-dict op is never skipped: the caller would otherwise
    # record op_indexes for ops that were not applied.
    if any(not 0 <= i < len(stored_ops) or not isinstance(stored_ops[i], dict) for i in indexes):
        raise StaleProposal
    ops = _OPS.validate_python(
        [{k: v for k, v in stored_ops[i].items() if k != "label"} for i in indexes]
    )
    display = proposal.get("display")
    shown = [display[i] for i in indexes if i < len(display)] if isinstance(display, list) else []
    for item in shown:  # a move off a removed day only makes sense with its stay change
        params = _shown_params(item)
        if params is not None and "shrink_op" in params and params["shrink_op"] not in indexes:
            raise HTTPException(
                status.HTTP_422_UNPROCESSABLE_CONTENT,
                "A move off a removed day needs its stay change selected too.",
            )
    known = place_ids_in_tool_results(await service.list_messages(db, session))
    if ops and len(indexes) < len(stored_ops) and _is_skeleton(ops):
        return await _load_skeleton_subset(
            db, access, user, known, proposal, stored_ops, indexes, ops
        )
    await _validate(db, access.trip.id, ops, known, user.id, access, shown)
    return ops


def _is_skeleton(ops: list[Any]) -> bool:
    return all(isinstance(op, AddStay | AddTransport) for op in ops)


async def _load_skeleton_subset(
    db: AsyncSession,
    access: TripAccess,
    user: User,
    known: set[uuid.UUID],
    proposal: dict[str, Any],
    stored_ops: list[Any],
    indexes: list[int],
    ops: list[Any],
) -> list[Any]:
    """A ticked subset of stays and transport. Day numbers and `op:N` refs belong to the whole
    list, so staleness is checked on the full proposal (every op, as shown on the card); then a
    ticked transport must name only ticked stays (422, the proposal stays pending) and its refs
    are renumbered to the positions in the subset."""
    full = _OPS.validate_python([{k: v for k, v in o.items() if k != "label"} for o in stored_ops])
    display = proposal.get("display")
    shown = list(display) if isinstance(display, list) else []
    await _validate(db, access.trip.id, full, known, user.id, access, shown)
    position = {original: new for new, original in enumerate(indexes)}
    renumbered: list[Any] = []
    for op in ops:
        if isinstance(op, AddTransport):
            refs: dict[str, str] = {}
            for field in ("from_ref", "to_ref"):
                ref = getattr(op, field)
                if ref.startswith("op:"):
                    original = int(ref[3:])  # digits: the full list was validated above
                    if original not in position:
                        raise HTTPException(
                            status.HTTP_422_UNPROCESSABLE_CONTENT,
                            "A transport needs its stays selected too.",
                        )
                    refs[field] = f"op:{position[original]}"
            op = op.model_copy(update=refs)
        renumbered.append(op)
    return renumbered


async def confirm(
    db: AsyncSession,
    user: User,
    message_id: uuid.UUID,
    routing: Router,
    op_indexes: list[int] | None = None,
) -> tuple[ChatMessage, ProposalApplied]:
    """Applies the proposal's ops (all, or only `op_indexes`) all or nothing and stores what was
    applied, with the undo plan, on the message. That happens in the confirm's transaction, except
    for set_lodging and add_expense proposals: their services commit themselves, so the store
    follows right after that commit."""
    message, session = await _load_pending(db, user, message_id)
    access = await get_trip_access(db, user, session.trip_id, "editor")  # re-checked now
    trip_id = access.trip.id
    proposal = message.proposal or {}
    indexes = _select_ops(proposal.get("ops"), op_indexes)
    try:
        ops = await load_ops(db, session, access, user, message, indexes)
    except StaleProposal, ValidationError:
        raise await _reject_stale(db, message) from None

    message_pk = message.id
    before = await legs.snapshot(db, trip_id)
    state = await undo.snapshot(db, trip_id)
    created = undo.Created()
    try:
        await service.resolve_proposal(db, message, "confirmed")  # pending -> confirmed, once
        await _apply_ops(db, access, ops, created)
        # Only the pairs this confirm created; stale legs were cleaned up in the transaction.
        new_pairs = await legs.new_pairs_to_route(db, trip_id, before)
        applied = await _applied(db, trip_id, ops, indexes, state, created)
        await service.record_applied(db, message, applied.model_dump(mode="json"))
        await db.commit()
    except service.ProposalNotPending:
        await db.rollback()
        raise HTTPException(
            status.HTTP_409_CONFLICT, "This proposal was already answered."
        ) from None
    except HTTPException as exc:
        await db.rollback()  # undoes the status change and every op applied so far
        if exc.status_code >= 500:  # a service problem, not a stale proposal: stays pending
            raise
        message = await db.get(ChatMessage, message_pk) or message
        raise await _reject_stale(db, message) from None
    except Exception:
        await db.rollback()
        raise
    try:
        await legs.compute(db, access.trip, routing, new_pairs)  # routing runs after the commit
    except Exception as exc:  # derived data; the itinerary change is already saved
        logger.warning("Leg routing after chat confirm failed: %s", type(exc).__name__)
    return message, applied


async def _applied(
    db: AsyncSession,
    trip_id: uuid.UUID,
    ops: list[Any],
    indexes: list[int],
    state: undo.Snapshot,
    created: undo.Created,
) -> ProposalApplied:
    try:
        async with db.begin_nested():  # a DB error rolls back to here, the transaction stays usable
            plan, days = await undo.build(db, trip_id, ops, state, created)
    except Exception as exc:  # derived data: never fail a confirm that already applied its ops
        logger.warning("Building the undo plan of a chat confirm failed: %s", type(exc).__name__)
        plan, days = None, []
    return ProposalApplied(op_indexes=indexes, undo=plan, days=days)
