"""Planner runs: create, read, and the hooks the draft pipeline calls to finish a run."""

import copy
import hashlib
import uuid
from datetime import datetime
from typing import Any

from fastapi import HTTPException, status
from pydantic import BaseModel, ValidationError
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.planner.models import PlannerRun
from rumbo.planner.schemas import (
    DraftProposal,
    FeasibilityProposal,
    PickPlaceRequest,
    PlannerRunCreate,
    ReflowProposal,
)
from rumbo.trips.access import TripAccess
from rumbo.trips.models import Place


class InvalidProposal(ValueError):
    """The proposal does not match the schema for the run's kind."""


def run_not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Planner run not found")


async def _insert_run(
    db: AsyncSession, access: TripAccess, kind: str, prompt: str, day_id: uuid.UUID | None
) -> PlannerRun:
    run = PlannerRun(
        trip_id=access.trip.id,
        created_by_user_id=access.user.id,
        kind=kind,
        day_id=day_id,
        status="running",
        prompt=prompt,
        applied_days=[],
    )
    db.add(run)
    await db.commit()
    await db.refresh(run)
    return run


async def create_run(db: AsyncSession, access: TripAccess, body: PlannerRunCreate) -> PlannerRun:
    """Stores a run in `running`. The pipeline (draft/reflow) picks it up and finishes it with
    `set_proposed` / `set_failed`."""
    return await _insert_run(
        db, access, body.kind, body.prompt, body.day_id if body.kind == "reflow" else None
    )


async def create_proposed_run(
    db: AsyncSession,
    access: TripAccess,
    kind: str,
    prompt: str,
    proposal: Any,
    model: str | None,
) -> PlannerRun:
    """Stores a run that is already `proposed` (synchronous flows such as feasibility fixes).
    Raises `InvalidProposal` before anything is written."""
    stored = validate_proposal(kind, proposal)
    run = PlannerRun(
        trip_id=access.trip.id,
        created_by_user_id=access.user.id,
        kind=kind,
        status="proposed",
        prompt=prompt,
        proposal=stored,
        model=model,
        applied_days=[],
    )
    db.add(run)
    await db.commit()
    await db.refresh(run)
    return run


async def list_runs(db: AsyncSession, trip_id: uuid.UUID) -> list[PlannerRun]:
    rows = await db.scalars(
        select(PlannerRun)
        .where(PlannerRun.trip_id == trip_id)
        .order_by(PlannerRun.created_at.desc(), PlannerRun.id)
    )
    return list(rows)


async def get_run(db: AsyncSession, trip_id: uuid.UUID, run_id: uuid.UUID) -> PlannerRun:
    run = await db.scalar(
        select(PlannerRun).where(PlannerRun.id == run_id, PlannerRun.trip_id == trip_id)
    )
    if run is None:
        raise run_not_found()
    return run


def validate_proposal(kind: str, proposal: Any) -> dict[str, Any]:
    """The JSON to store: the schema of the run's kind (draft and import, reflow, fix)."""
    schema: type[BaseModel]
    if kind in ("draft", "import"):
        schema = DraftProposal
    elif kind == "reflow":
        schema = ReflowProposal
    elif kind == "feasibility":
        schema = FeasibilityProposal
    else:
        raise InvalidProposal(f"No proposal schema for kind {kind!r} yet")
    try:
        model = schema.model_validate(proposal)
    except ValidationError as exc:
        raise InvalidProposal(str(exc)) from exc
    return model.model_dump(mode="json")


async def set_proposed(
    db: AsyncSession, run_id: uuid.UUID, proposal: Any, model: str | None
) -> bool:
    """Pipeline hook: running -> proposed. Validates the proposal (raises `InvalidProposal`,
    run unchanged) and commits. False when the run is no longer `running` (discarded, ...)."""
    kind = await db.scalar(select(PlannerRun.kind).where(PlannerRun.id == run_id))
    if kind is None:
        return False
    stored = validate_proposal(kind, proposal)
    result = await db.execute(
        update(PlannerRun)
        .where(PlannerRun.id == run_id, PlannerRun.status == "running")
        .values(status="proposed", proposal=stored, model=model, error=None, error_code=None)
        .returning(PlannerRun.id)
    )
    changed = result.first() is not None
    await db.commit()
    return changed


async def set_failed(
    db: AsyncSession, run_id: uuid.UUID, error: str, error_code: str | None = None
) -> bool:
    """Pipeline hook: running -> failed with a user-facing message and a machine-readable code
    the UI can react to. False when not running."""
    result = await db.execute(
        update(PlannerRun)
        .where(PlannerRun.id == run_id, PlannerRun.status == "running")
        .values(status="failed", error=error[:2_000], error_code=error_code)
        .returning(PlannerRun.id)
    )
    changed = result.first() is not None
    await db.commit()
    return changed


# `feasibility` fix runs are created already `proposed` (fix.py), so none is ever `running`.
PIPELINE_KINDS = ("draft", "reflow", "import")


async def fail_stale_runs(
    db: AsyncSession, older_than: datetime, error: str, error_code: str | None = None
) -> int:
    """Recovery after a restart: running draft, reflow and import runs created before
    `older_than` become failed (their background task is gone). Conditional on `running` like
    `set_failed`, so a run that finished meanwhile is not overwritten. Does not commit; the
    caller owns the transaction. Returns the number of runs failed."""
    result = await db.execute(
        update(PlannerRun)
        .where(
            PlannerRun.status == "running",
            PlannerRun.kind.in_(PIPELINE_KINDS),
            PlannerRun.created_at < older_than,
        )
        .values(status="failed", error=error[:2_000], error_code=error_code)
        .returning(PlannerRun.id)
    )
    return len(result.all())


MAX_RUNNING_REFLOWS = 2  # per user and trip, separate from the draft cap
MAX_RUNNING_IMPORTS = 2  # per user and trip, separate from the draft cap


async def count_running(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID, kind: str) -> int:
    return (
        await db.scalar(
            select(func.count())
            .select_from(PlannerRun)
            .where(
                PlannerRun.trip_id == trip_id,
                PlannerRun.created_by_user_id == user_id,
                PlannerRun.kind == kind,
                PlannerRun.status == "running",
            )
        )
        or 0
    )


async def count_running_drafts(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> int:
    return await count_running(db, trip_id, user_id, "draft")


def _lock_key(trip_id: uuid.UUID, user_id: uuid.UUID, kind: str = "draft") -> int:
    # Drafts keep the original key; other kinds lock independently of them.
    name = f"{trip_id}:{user_id}" if kind == "draft" else f"{trip_id}:{user_id}:{kind}"
    digest = hashlib.blake2b(name.encode(), digest_size=8).digest()
    return int.from_bytes(digest, "big", signed=True)


async def _create_limited(
    db: AsyncSession,
    access: TripAccess,
    kind: str,
    prompt: str,
    day_id: uuid.UUID | None,
    max_running: int,
) -> PlannerRun:
    """`create_run` unless the user already has `max_running` running `kind` runs on the trip
    (409). A transaction-scoped advisory lock on (trip, user, kind) serializes count and insert;
    it is released by the commit in `create_run` (or by the rollback on 409)."""
    await db.execute(
        select(func.pg_advisory_xact_lock(_lock_key(access.trip.id, access.user.id, kind)))
    )
    if await count_running(db, access.trip.id, access.user.id, kind) >= max_running:
        await db.rollback()
        what = {"draft": "drafts are", "import": "imports are"}.get(kind, "reflows are")
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"Two {what} already running for this trip. Wait for one to finish.",
        )
    return await _insert_run(db, access, kind, prompt, day_id)


async def create_limited_draft_run(
    db: AsyncSession, access: TripAccess, body: PlannerRunCreate, max_running: int
) -> PlannerRun:
    return await _create_limited(db, access, "draft", body.prompt, None, max_running)


async def create_limited_reflow_run(
    db: AsyncSession, access: TripAccess, body: PlannerRunCreate, max_running: int
) -> PlannerRun:
    return await _create_limited(db, access, "reflow", body.prompt, body.day_id, max_running)


async def create_limited_import_run(
    db: AsyncSession, access: TripAccess, label: str, max_running: int = MAX_RUNNING_IMPORTS
) -> PlannerRun:
    """An import run; `label` (the file name, never the imported text) is stored as its prompt."""
    return await _create_limited(db, access, "import", label[:200], None, max_running)


def _invalid_pick(detail: str) -> HTTPException:
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, detail)


def _picked_item(proposal: dict[str, Any], body: PickPlaceRequest) -> dict[str, Any]:
    """The stop, stay or lodging dict of the stored proposal the request names (422 if none)."""
    try:
        if body.day_index is not None and body.stop_index is not None:
            return proposal["days"][body.day_index]["stops"][body.stop_index]  # type: ignore[no-any-return]
        if body.stay_index is None:
            raise KeyError
        stay = proposal["stays"][body.stay_index]
        if body.lodging_index is None:
            return stay  # type: ignore[no-any-return]
        return stay["lodgings"][body.lodging_index]  # type: ignore[no-any-return]
    except KeyError, IndexError, TypeError:
        raise _invalid_pick("No such place in this proposal") from None


async def pick_place(
    db: AsyncSession, access: TripAccess, run_id: uuid.UUID, body: PickPlaceRequest
) -> PlannerRun:
    """Swaps a flagged place of a `proposed` run for one of its stored alternatives (name,
    location, place) and clears the flag. Writes nothing but the proposal. 409 when the run is
    not `proposed`, 422 for an unknown item or a place that is not one of its alternatives."""
    run = await db.scalar(
        select(PlannerRun)
        .where(PlannerRun.id == run_id, PlannerRun.trip_id == access.trip.id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if run is None:
        raise run_not_found()
    if run.status != "proposed" or run.proposal is None:
        await db.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT, "Only a proposed run can be changed")
    proposal = copy.deepcopy(run.proposal)
    item = _picked_item(proposal, body)
    if str(body.place_id) not in {str(a.get("place_id")) for a in item.get("alternatives") or []}:
        await db.rollback()
        raise _invalid_pick("That place is not one of the alternatives")
    place = await db.scalar(
        select(Place).where(Place.id == body.place_id, Place.deleted_at.is_(None))
    )
    if place is None:
        await db.rollback()
        raise _invalid_pick("That place is not one of the alternatives")
    lon, lat = place.location
    item.update(
        name=place.name[:200],
        place_id=str(place.id),
        longitude=lon,
        latitude=lat,
        check_place=None,
        alternatives=[],
    )
    if "unresolved" in item:
        item["unresolved"] = False
    try:
        run.proposal = validate_proposal(run.kind, proposal)
    except InvalidProposal:
        await db.rollback()
        raise _invalid_pick("No such place in this proposal") from None
    await db.commit()
    await db.refresh(run)
    return run
