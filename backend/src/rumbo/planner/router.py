import dataclasses
import logging
import uuid
from typing import Annotated

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import service as ai_service
from rumbo.ai_settings.deps import AiAccess, optional_ai, require_ai
from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.integrations.geocoding import (
    Geocoder,
    PhotonAccommodationSearch,
    get_accommodation_search,
    get_geocoder,
)
from rumbo.integrations.pois.overpass import OverpassClient, get_poi_source
from rumbo.integrations.routing import Router, get_router
from rumbo.integrations.weather import WeatherSource, get_weather_source
from rumbo.planner import apply, fix, reflow, runs, service, wording
from rumbo.planner.draft import (
    MAX_RUNNING_DRAFTS,
    BBox,
    DraftJob,
    DraftRunner,
    LodgingSearch,
    TripSnapshot,
    get_draft_runner,
    load_destination,
    load_stays,
)
from rumbo.planner.schemas import (
    DayScheduleOut,
    DayWeatherOut,
    FixRequest,
    IssueOut,
    PlannerRunApply,
    PlannerRunCreate,
    PlannerRunOut,
)
from rumbo.pois.accommodation import new_cache as new_accommodation_cache
from rumbo.pois.accommodation import search_accommodation
from rumbo.pois.schemas import AccommodationOut
from rumbo.trips.access import TripAccess, require_trip_role

router = APIRouter(prefix="/trips/{trip_id}", tags=["planner"])
logger = logging.getLogger(__name__)

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Weather = Annotated[WeatherSource, Depends(get_weather_source)]


@router.get("/feasibility")
async def feasibility(
    trip_id: uuid.UUID, access: AnyMember, db: Db, weather: Weather
) -> list[IssueOut]:
    return await service.check_trip(db, access.trip, weather)


@router.get("/weather")
async def trip_weather(
    trip_id: uuid.UUID, access: AnyMember, db: Db, weather: Weather
) -> list[DayWeatherOut]:
    """Daily forecast per trip day inside the forecast window (today..today+14, UTC date), at the
    day's overnight stop or last stop. Days outside the window, without a place, or during a
    provider outage are left out (never an error)."""
    return await service.trip_weather(db, access.trip, weather)


@router.get("/days/{day_id}/schedule")
async def day_schedule(
    trip_id: uuid.UUID, day_id: uuid.UUID, access: AnyMember, db: Db
) -> DayScheduleOut:
    out = await service.day_schedule(db, access.trip, day_id)
    if out is None:
        raise HTTPException(404, "Not Found")
    return out


@router.post("/feasibility/explain")
async def explain_feasibility(
    trip_id: uuid.UUID,
    access: AnyMember,
    db: Db,
    ai: Annotated[AiAccess | None, Depends(optional_ai)],
    settings: Annotated[Settings, Depends(get_settings)],
    weather: Weather,
    user: Annotated[User, Depends(current_user)],
) -> wording.Explained:
    """The issues of GET /feasibility with short AI wording and a suggested fix (text only).
    Needs the caller's own key; without one (or on any AI problem) it returns the plain
    messages with `ai: false` and a `fallback_reason`, never an AI error."""
    issues = await service.check_trip(db, access.trip, weather)
    day_numbers = await service.trip_day_numbers(db, access.trip)
    return await wording.explain(db, ai, issues, settings, user.locale, day_numbers=day_numbers)


Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]


async def fix_ai(user: Annotated[User, Depends(current_user)], db: Db) -> AiAccess:
    return await require_ai(user, db)  # 403 AI_KEY_REQUIRED


@router.post("/feasibility/fix", status_code=201)
async def fix_feasibility(
    trip_id: uuid.UUID,
    body: FixRequest,
    access: Editor,
    db: Db,
    ai: Annotated[AiAccess, Depends(fix_ai)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> PlannerRunOut:
    """A suggested fix for one current warning as a `feasibility` run in `proposed` (moves or
    removals of existing stops). Nothing changes until `POST /planner-runs/{id}/apply`. Editor
    plus the caller's own key; 404 if the warning is gone, 429 at the daily limit, 502 when the
    AI gave nothing valid (no run is stored then)."""
    run = await fix.propose_fix(db, access, ai, body, settings)
    return PlannerRunOut.model_validate(run)


async def draft_ai(
    body: PlannerRunCreate,
    user: Annotated[User, Depends(current_user)],
    db: Db,
) -> AiAccess | None:
    """Drafts and reflows need the user's own valid AI key (403 AI_KEY_REQUIRED); other kinds
    do not."""
    if body.kind not in ("draft", "reflow"):
        return None
    return await require_ai(user, db)


def _lodging_search(
    request: Request,
    geocoder: Geocoder,
    overpass: OverpassClient,
    photon: PhotonAccommodationSearch | None,
) -> LodgingSearch:
    """`search_accommodation` with the app's providers and the cache the places router shares."""
    state = request.app.state
    if not hasattr(state, "accommodation_cache"):
        state.accommodation_cache = new_accommodation_cache()
    cache = state.accommodation_cache

    async def search(
        db: AsyncSession, *, query: str, near: tuple[float, float], bbox: BBox | None, lang: str
    ) -> list[AccommodationOut]:
        return await search_accommodation(
            db,
            query=query,
            near=near,
            bbox=bbox,
            lang=lang,
            photon=photon,
            overpass=overpass,
            geocoder=geocoder,
            cache=cache,
        )

    return search


@router.post("/planner-runs", status_code=201)
async def create_run(
    trip_id: uuid.UUID,
    body: PlannerRunCreate,
    access: Editor,
    db: Db,
    background: BackgroundTasks,
    ai: Annotated[AiAccess | None, Depends(draft_ai)],
    user: Annotated[User, Depends(current_user)],
    settings: Annotated[Settings, Depends(get_settings)],
    geocoder: Annotated[Geocoder, Depends(get_geocoder)],
    routing: Annotated[Router, Depends(get_router)],
    overpass: Annotated[OverpassClient, Depends(get_poi_source)],
    photon: Annotated[PhotonAccommodationSearch | None, Depends(get_accommodation_search)],
    request: Request,
    runner: Annotated[DraftRunner, Depends(get_draft_runner)],
) -> PlannerRunOut:
    """Stores a run in `running`. For drafts and reflows (AI key required, daily limit checked
    first) the pipeline runs as a background task after this response and finishes the run.
    A reflow (body `day_id`) covers one day: 404 for a day outside the trip."""
    if ai is None:
        run = await runs.create_run(db, access, body)
        return PlannerRunOut.model_validate(run)
    day_id = body.day_id if body.kind == "reflow" else None
    feature = "reflow" if day_id is not None else "draft"
    # Atomic limit check + reservation (commits); settled by the pipeline, released on failure.
    # Accepted orphans: if the process dies before the background task runs, or finish/release
    # fails (logged, swallowed), the empty reservation row stays and counts as one call.
    reservation = await ai_service.reserve_usage(
        db, ai.user_id, feature, ai.provider, ai.model, settings
    )
    try:
        if day_id is not None:
            job = await reflow.snapshot_job(
                db,
                access.trip,
                day_id,
                request=body.prompt,
                access=ai,
                settings=settings,
                geocoder=geocoder,
                router=routing,
                locale=user.locale,
            )
            run = await runs.create_limited_reflow_run(db, access, body, runs.MAX_RUNNING_REFLOWS)
        else:
            run = await runs.create_limited_draft_run(db, access, body, MAX_RUNNING_DRAFTS)
            trip = access.trip
            job = DraftJob(
                run_id=run.id,
                access=ai,
                trip=TripSnapshot(
                    title=trip.title,
                    travel_style=trip.travel_style,
                    start_date=trip.start_date,
                    end_date=trip.end_date,
                    vehicle_profile=trip.vehicle_profile,
                    max_drive_minutes_per_day=trip.max_drive_minutes_per_day,
                    ev_range_km=trip.ev_range_km,
                    daily_budget_minor=trip.daily_budget_minor,
                    daily_budget_currency=trip.daily_budget_currency,
                    destination=await load_destination(db, trip),
                    stays=await load_stays(db, trip),
                ),
                prompt=body.prompt,
                settings=settings,
                geocoder=geocoder,
                router=routing,
                lodging_search=_lodging_search(request, geocoder, overpass, photon),
                locale=user.locale,
            )
        out = PlannerRunOut.model_validate(run)
    except BaseException:
        await db.rollback()
        try:
            await ai_service.release_usage(db, reservation)
        except Exception:
            # the original error must reach the client, not the release failure
            logger.exception("planner run reservation could not be released")
        raise
    background.add_task(runner, dataclasses.replace(job, run_id=run.id, reservation=reservation))
    return out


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
