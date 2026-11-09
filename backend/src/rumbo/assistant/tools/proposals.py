"""Proposal tools. They validate and return a proposal object; they never write.

The orchestrator stores the proposal on the assistant message. It is applied only after the
user taps Confirm (see the confirm endpoint), re-validated against the then-current trip.
"""

import uuid
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from sqlalchemy import select

from rumbo.assistant.tools.base import Output, Tool, ToolContext, ToolError
from rumbo.assistant.tools.read import Args
from rumbo.trips import itinerary_service
from rumbo.trips.itinerary_schemas import DayTitle, Minutes, Position, StopKind
from rumbo.trips.models import Place

MAX_OPS = 30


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


Op = Annotated[AddStop | MoveStop | RemoveStop | RenameDay, Field(discriminator="op")]


class ProposeChangesArgs(Args):
    summary: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)
    ] = Field(description="One or two sentences for the user: what this change does.")
    ops: list[Op] = Field(min_length=1, max_length=MAX_OPS)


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

    for op in args.ops:
        item = op.model_dump(mode="json", exclude_none=True)
        match op:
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
    )
]
