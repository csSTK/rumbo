"""Proposal tools. They validate and return a proposal object; they never write.

The orchestrator stores the proposal on the assistant message. It is applied only after the
user taps Confirm (see the confirm endpoint), re-validated against the then-current trip.
"""

import uuid
from collections.abc import Iterable
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import select

from rumbo.assistant.tools.base import Output, Tool, ToolContext, ToolError
from rumbo.assistant.tools.read import Args
from rumbo.checklist.models import ChecklistItem
from rumbo.checklist.prompts import MAX_SUGGESTIONS
from rumbo.checklist.suggestions import SuggestionItem, normalize
from rumbo.trips import itinerary_service, stays_service
from rumbo.trips.itinerary_schemas import DayTitle, Minutes, Position, StopKind
from rumbo.trips.models import Place

MAX_OPS = 30
MAX_STAY_NIGHTS = 60


class _Op(BaseModel):
    model_config = ConfigDict(extra="forbid")


class AddStop(_Op):
    op: Literal["add_stop"]
    day_id: uuid.UUID
    place_id: uuid.UUID = Field(description="A place_id from search_places or used in this trip.")
    kind: StopKind = "other"
    position: Position | None = Field(default=None, description="0-based; default: append.")
    duration_minutes: Minutes | None = None


class MoveStop(_Op):
    op: Literal["move_stop"]
    stop_id: uuid.UUID
    day_id: uuid.UUID | None = Field(default=None, description="Target day; default: same day.")
    position: Position | None = Field(default=None, description="0-based position in the day.")


class RemoveStop(_Op):
    op: Literal["remove_stop"]
    stop_id: uuid.UUID


class RenameDay(_Op):
    op: Literal["rename_day"]
    day_id: uuid.UUID
    title: DayTitle


class SetStayNights(_Op):
    op: Literal["set_stay_nights"]
    stay_id: uuid.UUID
    nights: Annotated[int, Field(ge=1, le=MAX_STAY_NIGHTS, description="New number of nights.")]


class AddChecklistItems(_Op):
    op: Literal["add_checklist_items"]
    items: list[SuggestionItem] = Field(min_length=1, max_length=MAX_SUGGESTIONS)


# What `propose_changes` accepts (itinerary edits only) and what may be stored and applied.
ItineraryOp = Annotated[
    AddStop | MoveStop | RemoveStop | RenameDay | SetStayNights, Field(discriminator="op")
]
Op = Annotated[
    AddStop | MoveStop | RemoveStop | RenameDay | SetStayNights | AddChecklistItems,
    Field(discriminator="op"),
]


class ProposeChangesArgs(Args):
    summary: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ] = Field(description="One or two sentences for the user: what this change does.")
    ops: list[ItineraryOp] = Field(min_length=1, max_length=MAX_OPS)


def doomed_days(
    stays: dict[uuid.UUID, Any], days: Iterable[Any], ops: Iterable[Any]
) -> set[uuid.UUID]:
    """Ids of the days that the proposal's nights decreases soft-delete (the last days of a
    stay). Other ops must not touch them: the rows are gone once the shrink is applied."""
    gone: set[uuid.UUID] = set()
    for op in ops:
        stay = stays.get(op.stay_id) if isinstance(op, SetStayNights) else None
        if stay is not None and op.nights < stay.nights:
            own = [d.id for d in days if d.stay_id == op.stay_id]
            gone.update(own[op.nights :])
    return gone


def touches(op: Any, days: dict[uuid.UUID, Any], stops: dict[uuid.UUID, Any]) -> set[uuid.UUID]:
    """Day ids a day or stop op works on (source and target)."""
    out: set[uuid.UUID] = set()
    if isinstance(op, AddStop | RenameDay):
        out.add(op.day_id)
    elif isinstance(op, MoveStop | RemoveStop):
        if op.stop_id in stops:
            out.add(stops[op.stop_id].day_id)
        if isinstance(op, MoveStop) and op.day_id is not None:
            out.add(op.day_id)
    return out


async def propose_changes(ctx: ToolContext, args: ProposeChangesArgs) -> Output:
    days = {d.id: d for d in await itinerary_service.list_days(ctx.db, ctx.trip.id)}
    stops = {s.id: s for d in days.values() for s in d.stops}
    trip_places = {s.place_id for s in stops.values()}
    touched: set[uuid.UUID] = set()
    renamed: set[uuid.UUID] = set()
    ops: list[dict[str, Any]] = []

    def day(day_id: uuid.UUID) -> Any:
        if day_id not in days:
            raise ToolError("Day not found in this trip.")
        return days[day_id]

    def stop(stop_id: uuid.UUID) -> Any:
        if stop_id not in stops:
            raise ToolError("Stop not found in this trip.")
        if stop_id in touched:
            raise ToolError("A stop can be changed by only one operation per proposal.")
        touched.add(stop_id)
        return stops[stop_id]

    stays = {s.id: s for s in await stays_service.list_stays(ctx.db, ctx.trip.id)}
    stay_changed: set[uuid.UUID] = set()
    for op in args.ops:
        item = op.model_dump(mode="json", exclude_none=True)
        match op:
            case SetStayNights():
                current = stays.get(op.stay_id)
                if current is None:
                    raise ToolError("Stay not found in this trip.")
                if op.stay_id in stay_changed:
                    raise ToolError("A stay can be changed once per proposal.")
                if op.nights == current.nights:
                    raise ToolError(f"The stay already has {op.nights} nights.")
                stay_changed.add(op.stay_id)
                place = await ctx.db.get(Place, current.place_id)
                name = place.name if place else "the stay"
                item["label"] = f"Change {name} from {current.nights} to {op.nights} nights"
                if op.nights < current.nights:
                    item["label"] += " (the last days and their stops are removed)"
            case AddStop():
                target = day(op.day_id)
                if op.place_id not in trip_places and op.place_id not in ctx.known_place_ids:
                    raise ToolError("Place unknown: use a place_id from search_places.")
                place = await ctx.db.scalar(
                    select(Place).where(Place.id == op.place_id, Place.deleted_at.is_(None))
                )
                if place is None:
                    raise ToolError("Place unknown: use a place_id from search_places.")
                item["label"] = f"Add {place.name} to day {target.position + 1}"
            case MoveStop():
                s = stop(op.stop_id)
                target = day(op.day_id) if op.day_id is not None else day(s.day_id)
                item["label"] = f"Move {s.place.name} to day {target.position + 1}"
            case RemoveStop():
                s = stop(op.stop_id)
                item["label"] = f"Remove {s.place.name}"
            case RenameDay():
                d = day(op.day_id)
                if op.day_id in renamed:
                    raise ToolError("A day can be renamed only once per proposal.")
                renamed.add(op.day_id)
                item["label"] = f"Rename day {d.position + 1} to {op.title}"
        ops.append(item)

    doomed = doomed_days(stays, days.values(), args.ops)
    if any(touches(op, days, stops) & doomed for op in args.ops):
        raise ToolError(
            "A shrinking stay removes days that other operations in this proposal use. "
            "Propose the nights change on its own."
        )
    proposal = {"summary": args.summary, "ops": ops}
    return Output(
        {
            "status": "proposal_created",
            "message": "The proposal is shown to the user as a card. Nothing is changed until "
            "the user confirms; tell them what you propose and ask them to confirm.",
            "ops": len(ops),
        },
        proposal,
    )


class SetStayNightsArgs(Args):
    stay_id: uuid.UUID = Field(description="A stay id from get_trip.")
    nights: Annotated[int, Field(ge=1, le=MAX_STAY_NIGHTS)]
    summary: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ] = Field(description="One or two sentences for the user: what this change does.")


async def set_stay_nights(ctx: ToolContext, args: SetStayNightsArgs) -> Output:
    return await propose_changes(
        ctx,
        ProposeChangesArgs(
            summary=args.summary,
            ops=[SetStayNights(op="set_stay_nights", stay_id=args.stay_id, nights=args.nights)],
        ),
    )


class ProposeChecklistItemsArgs(Args):
    summary: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ] = Field(description="One or two sentences for the user: what this adds.")
    items: list[SuggestionItem] = Field(
        min_length=1, max_length=MAX_SUGGESTIONS, description="Packing items to add."
    )


def dedupe_items(items: Iterable[SuggestionItem], existing: Iterable[str]) -> list[SuggestionItem]:
    """Drops titles the list already has or that repeat inside `items`."""
    seen = {normalize(t) for t in existing}
    out: list[SuggestionItem] = []
    for item in items:
        key = normalize(item.title)
        if key not in seen:
            seen.add(key)
            out.append(item)
    return out


async def live_titles(db: Any, trip_id: uuid.UUID) -> list[str]:
    rows = await db.scalars(
        select(ChecklistItem.title).where(
            ChecklistItem.trip_id == trip_id, ChecklistItem.deleted_at.is_(None)
        )
    )
    return list(rows)


async def propose_checklist_items(ctx: ToolContext, args: ProposeChecklistItemsArgs) -> Output:
    items = dedupe_items(args.items, await live_titles(ctx.db, ctx.trip.id))
    if not items:
        raise ToolError("All of these items are already on the packing list.")
    op = AddChecklistItems(op="add_checklist_items", items=items)
    item = op.model_dump(mode="json", exclude_none=True)
    names = ", ".join(i.title for i in items[:5]) + (", ..." if len(items) > 5 else "")
    item["label"] = f"Add {len(items)} packing item(s): {names}"
    return Output(
        {
            "status": "proposal_created",
            "message": "The proposal is shown to the user as a card. Nothing is added until "
            "the user confirms; tell them what you propose and ask them to confirm.",
            "items": len(items),
        },
        {"summary": args.summary, "ops": [item]},
    )


# TODO(lt4 follow-up): propose_expense and get_budget_summary once the budget epic exists.
PROPOSAL_TOOLS = [
    Tool(
        "propose_changes",
        "Propose edits to the itinerary: add_stop, move_stop, remove_stop, rename_day. This "
        "saves nothing; the user must confirm the proposal first. Use ids from get_trip / "
        "get_day, and place_ids from search_places.",
        ProposeChangesArgs,
        propose_changes,
        "editor",
    ),
    Tool(
        "set_stay_nights",
        "Propose a new number of nights for a stay (a run of nights at one place) from get_trip. "
        "Days are added or removed at the end of the stay. This saves nothing; the user must "
        "confirm first.",
        SetStayNightsArgs,
        set_stay_nights,
        "editor",
    ),
    Tool(
        "propose_checklist_items",
        "Propose items for the shared packing list (title, optional category and quantity). "
        "Titles already on the list are skipped. This saves nothing; the user must confirm "
        "first. Items are added unchecked and unassigned at the end of the list.",
        ProposeChecklistItemsArgs,
        propose_checklist_items,
        "editor",
    ),
]
