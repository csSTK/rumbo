import uuid
from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.common.db import get_session
from rumbo.integrations.routing import Router, get_router
from rumbo.planner import apply, runs, service
from rumbo.planner.schemas import IssueOut, PlannerRunApply, PlannerRunCreate, PlannerRunOut
from rumbo.trips.access import TripAccess, require_trip_role

router = APIRouter(prefix="/trips/{trip_id}", tags=["planner"])

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]


@router.get("/feasibility")
async def feasibility(trip_id: uuid.UUID, access: AnyMember, db: Db) -> list[IssueOut]:
    return await service.check_trip(db, access.trip)


Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]


@router.post("/planner-runs", status_code=201)
async def create_run(
    trip_id: uuid.UUID, body: PlannerRunCreate, access: Editor, db: Db
) -> PlannerRunOut:
    """Stores a run in `running`; the draft pipeline finishes it (separate bead)."""
    return PlannerRunOut.model_validate(await runs.create_run(db, access, body))


@router.get("/planner-runs")
async def list_runs(trip_id: uuid.UUID, access: AnyMember, db: Db) -> list[PlannerRunOut]:
    return [PlannerRunOut.model_validate(r) for r in await runs.list_runs(db, access.trip.id)]


@router.get("/planner-runs/{run_id}")
async def get_run(
    trip_id: uuid.UUID, run_id: uuid.UUID, access: AnyMember, db: Db
) -> PlannerRunOut:
    return PlannerRunOut.model_validate(await runs.get_run(db, access.trip.id, run_id))


@router.post("/planner-runs/{run_id}/apply")
async def apply_run(
    trip_id: uuid.UUID,
    run_id: uuid.UUID,
    body: PlannerRunApply,
    access: Editor,
    db: Db,
    routing: Annotated[Router, Depends(get_router)],
) -> PlannerRunOut:
    """Writes the proposal's days (all, or the listed indexes) after the existing days.
    409 when already applied/discarded, 422 when a day has unresolved stops."""
    return PlannerRunOut.model_validate(
        await apply.apply_run(db, access, routing, run_id, body.days)
    )


@router.post("/planner-runs/{run_id}/discard")
async def discard_run(
    trip_id: uuid.UUID, run_id: uuid.UUID, access: Editor, db: Db
) -> PlannerRunOut:
    return PlannerRunOut.model_validate(await apply.discard_run(db, access, run_id))
