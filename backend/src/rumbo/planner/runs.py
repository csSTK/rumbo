"""Planner runs: create, read, and the hooks the draft pipeline calls to finish a run."""

import uuid
from typing import Any

from fastapi import HTTPException, status
from pydantic import ValidationError
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.planner.models import PlannerRun
from rumbo.planner.schemas import DraftProposal, PlannerRunCreate
from rumbo.trips.access import TripAccess


class InvalidProposal(ValueError):
    """The proposal does not match the schema for the run's kind."""


def run_not_found() -> HTTPException:
    return HTTPException(status.HTTP_404_NOT_FOUND, "Planner run not found")


async def create_run(db: AsyncSession, access: TripAccess, body: PlannerRunCreate) -> PlannerRun:
    """Stores a run in `running`. The pipeline (draft/feasibility/reflow) picks it up and
    finishes it with `set_proposed` / `set_failed`."""
    run = PlannerRun(
        trip_id=access.trip.id,
        created_by_user_id=access.user.id,
        kind=body.kind,
        status="running",
        prompt=body.prompt,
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
    """The JSON to store. Only `draft` has a proposal schema so far."""
    if kind != "draft":
        raise InvalidProposal(f"No proposal schema for kind {kind!r} yet")
    try:
        model = DraftProposal.model_validate(proposal)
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
        .values(status="proposed", proposal=stored, model=model, error=None)
        .returning(PlannerRun.id)
    )
    changed = result.first() is not None
    await db.commit()
    return changed


async def set_failed(db: AsyncSession, run_id: uuid.UUID, error: str) -> bool:
    """Pipeline hook: running -> failed with a user-facing message. False when not running."""
    result = await db.execute(
        update(PlannerRun)
        .where(PlannerRun.id == run_id, PlannerRun.status == "running")
        .values(status="failed", error=error[:2_000])
        .returning(PlannerRun.id)
    )
    changed = result.first() is not None
    await db.commit()
    return changed
