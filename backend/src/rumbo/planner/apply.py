"""Apply / discard a planner run's proposal. The only place where a draft changes the itinerary.

Apply writes the selected proposal days (with their stops) through the itinerary services in
ONE transaction (all or nothing): the run row is locked first (`FOR UPDATE`), so concurrent
applies/discards of one run serialize and exactly one sees `proposed`. Draft days are APPENDED
after the trip's existing days, in the order of the proposal. Unresolved stops (no place_id)
cannot be written: applying a day that has one is rejected with 422 and nothing is written;
apply the other days one by one instead. Per-day apply records the applied proposal day
indexes in `applied_days`; the run becomes `applied` once all days are. Legs are routed
after the commit.
"""

import logging
import uuid

from fastapi import HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.integrations.routing import Router
from rumbo.planner.models import PlannerRun
from rumbo.planner.runs import InvalidProposal, run_not_found, validate_proposal
from rumbo.planner.schemas import (
    DraftProposal,
    DraftStay,
    DraftStop,
    FeasibilityProposal,
    ReflowProposal,
)
from rumbo.trips import itinerary_service, legs, lodgings_service, stays_service
from rumbo.trips import places as place_rules
from rumbo.trips.access import TripAccess
from rumbo.trips.itinerary_schemas import (
    DayCreate,
    DayUpdate,
    LodgingCreate,
    StayCreate,
    StopCreate,
    StopUpdate,
)
from rumbo.trips.models import Day, Stop, Trip

logger = logging.getLogger(__name__)


def _conflict(message: str) -> HTTPException:
    return HTTPException(status.HTTP_409_CONFLICT, message)


def _invalid(message: str) -> HTTPException:
    return HTTPException(status.HTTP_422_UNPROCESSABLE_CONTENT, message)


async def _lock_run(db: AsyncSession, trip_id: uuid.UUID, run_id: uuid.UUID) -> PlannerRun:
    run = await db.scalar(
        select(PlannerRun)
        .where(PlannerRun.id == run_id, PlannerRun.trip_id == trip_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if run is None:
        raise run_not_found()
    return run


def _stay_of_day(proposal: DraftProposal) -> list[int | None]:
    """Stay index of each proposal day (days belong to the stays in order); None without stays."""
    out: list[int | None] = []
    for k, stay in enumerate(proposal.stays):
        out.extend([k] * stay.nights)
    return out or [None] * len(proposal.days)


async def _create_lodgings(
    db: AsyncSession, access: TripAccess, stay: DraftStay, stay_days: list[Day]
) -> None:
    """The stay's proposed lodgings on its freshly created days, inside the caller's transaction
    (`lodgings_service.create_lodging(commit=False)`, so the service's validation applies). The
    days are new, so no other lodging holds them; the proposal was validated (nights inside the
    stay, no overlap)."""
    for proposed in stay.lodgings:
        if not await place_rules.usable_in_trip(db, access.trip.id, proposed.place_id):
            raise _invalid(f"Lodging {proposed.name}: its place does not exist.")
        nights = stay_days[proposed.first_night : proposed.last_night + 1]
        await lodgings_service.create_lodging(
            db,
            access,
            LodgingCreate(place_id=proposed.place_id, day_ids=[d.id for d in nights]),
            commit=False,
        )


async def apply_run(
    db: AsyncSession,
    access: TripAccess,
    routing: Router,
    run_id: uuid.UUID,
    days: list[int] | None = None,
) -> PlannerRun:
    trip_id = access.trip.id
    run = await _lock_run(db, trip_id, run_id)
    if run.status != "proposed":
        current = run.status
        await db.rollback()
        raise _conflict(f"This run is {current} and cannot be applied.")
    if run.kind == "reflow":
        return await _apply_reflow(db, access, routing, run, days)
    if run.kind == "feasibility":
        return await _apply_feasibility(db, access, routing, run, days)
    try:
        proposal = DraftProposal.model_validate(validate_proposal(run.kind, run.proposal))
    except InvalidProposal:
        await db.rollback()
        raise _invalid("The stored proposal is invalid and cannot be applied.") from None
    done = set(run.applied_days)
    wanted = (
        sorted(set(days))
        if days is not None
        else [i for i in range(len(proposal.days)) if i not in done]
    )
    if days is not None and any(not 0 <= i < len(proposal.days) for i in days):
        await db.rollback()
        raise _invalid("A day index is outside the proposal.")
    if days is not None and (len(set(days)) != len(days) or done & set(wanted)):
        await db.rollback()
        raise _conflict("A selected day was already applied.")
    if not wanted:
        await db.rollback()
        raise _conflict("Every day of this run was already applied.")
    stay_of = _stay_of_day(proposal)
    if proposal.stays:
        chosen = set(wanted)
        for n, stay in enumerate(proposal.stays):
            owned = {i for i, owner in enumerate(stay_of) if owner == n}
            if owned & chosen and not owned <= chosen:
                await db.rollback()
                raise _invalid(f"Stay {n + 1} ({stay.name}): apply all its days together.")
            if owned & chosen and stay.place_id is None:
                await db.rollback()
                raise _invalid(f"Stay {n + 1} ({stay.name}) is unresolved: it has no place.")
    for i in wanted:
        n = sum(1 for s in proposal.days[i].stops if s.place_id is None)
        if n:
            await db.rollback()
            raise _invalid(
                f"Day {i + 1} has {n} unresolved stop(s) without a place and cannot be applied."
            )

    before = await legs.snapshot(db, trip_id)
    try:
        stay_days: dict[int, uuid.UUID] = {}  # proposal day index -> its day created by a stay
        for n in sorted({o for i in wanted if (o := stay_of[i]) is not None}):
            stay = proposal.stays[n]
            if stay.place_id is None:  # checked above; keeps the type narrow
                continue
            created = await stays_service.create_stay(
                db,
                access,
                None,
                StayCreate(place_id=stay.place_id, nights=stay.nights),
                commit=False,
            )
            own = list(
                await db.scalars(
                    select(Day)
                    .where(Day.stay_id == created.id, Day.deleted_at.is_(None))
                    .order_by(Day.position)
                )
            )
            owned_days = [i for i, owner in enumerate(stay_of) if owner == n]
            for i, day_row in zip(owned_days, own, strict=True):
                stay_days[i] = day_row.id
            await _create_lodgings(db, access, stay, own)
        for i in wanted:
            draft = proposal.days[i]
            if i in stay_days:
                day_id = stay_days[i]
                await itinerary_service.update_day(
                    db,
                    access,
                    None,
                    day_id,
                    DayUpdate(
                        **{
                            k: v
                            for k, v in (("title", draft.title), ("notes", draft.notes))
                            if v is not None
                        }
                    ),
                    commit=False,
                )
            else:
                day_id = (
                    await itinerary_service.create_day(
                        db,
                        access,
                        None,
                        DayCreate(title=draft.title, notes=draft.notes),
                        commit=False,
                    )
                ).id
            for stop in draft.stops:
                if stop.place_id is None:  # checked above; keeps the type narrow
                    continue
                await itinerary_service.create_stop(
                    db,
                    access,
                    None,
                    day_id,
                    StopCreate(
                        place_id=stop.place_id,
                        kind=stop.kind,
                        duration_minutes=stop.duration_minutes,
                        notes=stop.reason or None,
                    ),
                    commit=False,
                )
        applied = sorted(done | set(wanted))
        run.applied_days = applied
        if len(applied) == len(proposal.days):
            run.status = "applied"
        new_pairs = await legs.new_pairs_to_route(db, trip_id, before)
        await db.commit()
    except Exception:
        await db.rollback()  # undoes every day and stop written so far
        raise
    try:
        await legs.compute(db, access.trip, routing, new_pairs, user_id=access.user.id)
    except Exception as exc:  # derived data; the itinerary change is already saved
        logger.warning("Leg routing after planner apply failed: %s", type(exc).__name__)
    await db.refresh(run)
    return run


async def _apply_reflow(
    db: AsyncSession,
    access: TripAccess,
    routing: Router,
    run: PlannerRun,
    days: list[int] | None,
) -> PlannerRun:
    """Replace the stops of the proposal's day with the proposed ones, in ONE transaction.
    409 when the day (or any of its stops) changed since the run started."""
    trip_id = access.trip.id
    if days is not None and days != [0]:
        await db.rollback()
        raise _invalid("A reflow proposal has only day 0.")
    try:
        proposal = ReflowProposal.model_validate(validate_proposal(run.kind, run.proposal))
    except InvalidProposal:
        await db.rollback()
        raise _invalid("The stored proposal is invalid and cannot be applied.") from None
    new_stops = proposal.days[0].stops
    n = sum(1 for s in new_stops if s.place_id is None)
    if n:
        await db.rollback()
        raise _invalid(f"The day has {n} unresolved stop(s) without a place and cannot be applied.")
    # Same lock order as the itinerary services (run row, then trip), then re-read the day.
    await db.execute(select(Trip.id).where(Trip.id == trip_id).with_for_update())
    day = await db.scalar(
        select(Day)
        .where(Day.id == proposal.day_id, Day.trip_id == trip_id, Day.deleted_at.is_(None))
        .execution_options(populate_existing=True)
    )
    live = list(
        await db.scalars(
            select(Stop)
            .where(Stop.day_id == proposal.day_id, Stop.deleted_at.is_(None))
            .order_by(Stop.position)
            .execution_options(populate_existing=True)
        )
    )
    current = sorted((str(s.id), s.version) for s in live)
    expected = sorted((str(b.id), b.version) for b in proposal.base_stops)
    if day is None or day.version != proposal.day_version or current != expected:
        await db.rollback()
        raise _conflict("The day changed since this run started. Run it again.")

    before = await legs.snapshot(db, trip_id)
    # Kept stops (found by the pipeline-set `kept_stop_id`, never LLM text; each live stop is
    # claimed once) are updated IN PLACE so their ids, times, notes and links survive; only
    # dropped stops are deleted and only new ones created.
    unclaimed = {s.id: s for s in live}
    plan: list[tuple[Stop | None, uuid.UUID, DraftStop]] = []
    for proposed in new_stops:
        if proposed.place_id is None:  # checked above; keeps the type narrow
            continue
        kept = unclaimed.pop(proposed.kept_stop_id, None) if proposed.kept_stop_id else None
        plan.append((kept, proposed.place_id, proposed))
    moved: set[uuid.UUID] = set()  # kept stops whose place really changes
    try:
        for dropped in unclaimed.values():
            await itinerary_service.delete_stop(db, access, None, dropped.id, commit=False)
        for position, (kept, place_id, proposed) in enumerate(plan):
            if kept is not None:
                # A place_id that is sent (even unchanged) re-routes the stop's legs, so it is
                # only sent when the kept stop really moves to another place.
                same_place = kept.place_id == place_id
                if not same_place:
                    moved.add(kept.id)
                await itinerary_service.update_stop(
                    db,
                    access,
                    None,
                    kept.id,
                    StopUpdate(
                        **({} if same_place else {"place_id": place_id}),
                        kind=proposed.kind,
                        # An omitted duration keeps the user's own; only a value replaces it.
                        **(
                            {}
                            if proposed.duration_minutes is None
                            else {"duration_minutes": proposed.duration_minutes}
                        ),
                        position=position,
                    ),
                    commit=False,
                )
            else:
                await itinerary_service.create_stop(
                    db,
                    access,
                    None,
                    day.id,
                    StopCreate(
                        place_id=place_id,
                        kind=proposed.kind,
                        duration_minutes=proposed.duration_minutes,
                        notes=proposed.reason or None,
                        position=position,
                    ),
                    commit=False,
                )
        run.applied_days = [0]
        run.status = "applied"
        # update_stop soft-deleted the legs of a moved kept stop; their keys are still in the
        # snapshot, so leave those keys out to route the pairs again in this apply.
        stale = {k for k in before if k[0] in moved or k[1] in moved}
        new_pairs = await legs.new_pairs_to_route(db, trip_id, before - stale)
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    try:
        await legs.compute(db, access.trip, routing, new_pairs, user_id=access.user.id)
    except Exception as exc:  # derived data; the itinerary change is already saved
        logger.warning("Leg routing after planner apply failed: %s", type(exc).__name__)
    await db.refresh(run)
    return run


async def _apply_feasibility(
    db: AsyncSession,
    access: TripAccess,
    routing: Router,
    run: PlannerRun,
    days: list[int] | None,
) -> PlannerRun:
    """Apply a fix proposal's moves/removals in ONE transaction. The stored proposal is
    validated again, and 409 when any involved day, or any live stop of those days, changed
    (version or membership) since the run was made."""
    trip_id = access.trip.id
    if days is not None and days != [0]:
        await db.rollback()
        raise _invalid("A fix proposal has only day 0.")
    try:
        proposal = FeasibilityProposal.model_validate(validate_proposal(run.kind, run.proposal))
    except InvalidProposal:
        await db.rollback()
        raise _invalid("The stored proposal is invalid and cannot be applied.") from None
    await db.execute(select(Trip.id).where(Trip.id == trip_id).with_for_update())
    day_ids = [d.id for d in proposal.base_days]
    live_days = list(
        await db.scalars(
            select(Day)
            .where(Day.id.in_(day_ids), Day.trip_id == trip_id, Day.deleted_at.is_(None))
            .execution_options(populate_existing=True)
        )
    )
    live_stops = list(
        await db.scalars(
            select(Stop)
            .where(Stop.day_id.in_(day_ids), Stop.deleted_at.is_(None))
            .execution_options(populate_existing=True)
        )
    )
    if sorted((str(d.id), d.version) for d in live_days) != sorted(
        (str(b.id), b.version) for b in proposal.base_days
    ) or sorted((str(s.id), s.version) for s in live_stops) != sorted(
        (str(b.id), b.version) for b in proposal.base_stops
    ):
        await db.rollback()
        raise _conflict("The trip changed since this fix was suggested. Ask for a new one.")

    before = await legs.snapshot(db, trip_id)
    try:
        for op in proposal.ops:
            if op.op == "remove":
                await itinerary_service.delete_stop(db, access, None, op.stop_id, commit=False)
            else:
                await itinerary_service.update_stop(
                    db,
                    access,
                    None,
                    op.stop_id,
                    StopUpdate(day_id=op.day_id, position=op.position),
                    commit=False,
                )
        run.applied_days = [0]
        run.status = "applied"
        new_pairs = await legs.new_pairs_to_route(db, trip_id, before)
        await db.commit()
    except Exception:
        await db.rollback()
        raise
    try:
        await legs.compute(db, access.trip, routing, new_pairs, user_id=access.user.id)
    except Exception as exc:  # derived data; the itinerary change is already saved
        logger.warning("Leg routing after planner apply failed: %s", type(exc).__name__)
    await db.refresh(run)
    return run


async def discard_run(db: AsyncSession, access: TripAccess, run_id: uuid.UUID) -> PlannerRun:
    """Never touches days or stops. Allowed while `running`, `proposed` or `failed` (a failed
    run is dismissed this way)."""
    run = await _lock_run(db, access.trip.id, run_id)
    if run.status not in ("running", "proposed", "failed"):
        current = run.status
        await db.rollback()
        raise _conflict(f"This run is {current} and cannot be discarded.")
    run.status = "discarded"
    await db.commit()
    await db.refresh(run)
    return run
