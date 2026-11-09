"""Planner runs: create, read, and the hooks the draft pipeline calls to finish a run."""

import hashlib
import uuid
from typing import Any

from fastapi import HTTPException, status
from pydantic import ValidationError
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.planner.models import PlannerRun
from rumbo.planner.schemas import DraftProposal, PlannerRunCreate, ReflowProposal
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
    """The JSON to store. `draft` and `reflow` have a proposal schema so far."""
    schema: type[DraftProposal]
    if kind == "draft":
        schema = DraftProposal
    elif kind == "reflow":
        schema = ReflowProposal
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


async def count_running_drafts(db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID) -> int:
    return (
        await db.scalar(
            select(func.count())
            .select_from(PlannerRun)
            .where(
                PlannerRun.trip_id == trip_id,
                PlannerRun.created_by_user_id == user_id,
                PlannerRun.kind == "draft",
                PlannerRun.status == "running",
            )
        )
        or 0
    )


def _lock_key(trip_id: uuid.UUID, user_id: uuid.UUID) -> int:
    digest = hashlib.blake2b(f"{trip_id}:{user_id}".encode(), digest_size=8).digest()
    return int.from_bytes(digest, "big", signed=True)


async def create_limited_draft_run(
    db: AsyncSession, access: TripAccess, body: PlannerRunCreate, max_running: int
) -> PlannerRun:
    """`create_run` unless the user already has `max_running` running drafts on the trip (409).
    A transaction-scoped advisory lock on (trip, user) serializes count and insert; it is
    released by the commit in `create_run` (or by the rollback on 409)."""
    await db.execute(select(func.pg_advisory_xact_lock(_lock_key(access.trip.id, access.user.id))))
    if await count_running_drafts(db, access.trip.id, access.user.id) >= max_running:
        await db.rollback()
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "Two drafts are already running for this trip. Wait for one to finish.",
        )
    return await create_run(db, access, body)
