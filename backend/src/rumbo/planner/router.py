import dataclasses
import logging
import uuid
from typing import Annotated

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import service as ai_service
from rumbo.ai_settings.deps import AiAccess, optional_ai, require_ai
from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.common.errors import CodedHTTPException
from rumbo.common.uploads import FILE_BODY, declared_length, enforce_upload_rate, read_form_file
from rumbo.config import Settings, get_settings
from rumbo.integrations.geocoding import (
    Geocoder,
    PhotonAccommodationSearch,
    get_accommodation_search,
    get_geocoder,
)
from rumbo.integrations.pois import PoiSource
from rumbo.integrations.pois.overpass import OverpassClient, get_poi_source
from rumbo.integrations.routing import Router, get_router
from rumbo.integrations.weather import WeatherSource, get_weather_source
from rumbo.planner import (
    apply,
    file_text,
    fix,
    importer,
    overnight_service,
    reflow,
    runs,
    service,
    wording,
)
from rumbo.planner.draft import (
    MAX_RUNNING_DRAFTS,
    BBox,
    DraftJob,
    DraftRunner,
    LodgingSearch,
    get_draft_runner,
    trip_snapshot,
)
from rumbo.planner.schemas import (
    DayScheduleOut,
    DayWeatherOut,
    FixRequest,
    ImportTextRequest,
    IssueOut,
    OvernightSuggestionsOut,
    PickPlaceRequest,
    PlannerRunApply,
    PlannerRunCreate,
    PlannerRunOut,
)
from rumbo.pois.accommodation import new_cache as new_accommodation_cache
from rumbo.pois.accommodation import search_accommodation
from rumbo.pois.schemas import AccommodationOut
from rumbo.pois.service import PoiCache
from rumbo.pois.service import new_cache as new_poi_cache
from rumbo.trips.access import TripAccess, require_trip_role
from rumbo.trips.models import Day

router = APIRouter(prefix="/trips/{trip_id}", tags=["planner"])
logger = logging.getLogger(__name__)

Db = Annotated[AsyncSession, Depends(get_session)]
AnyMember = Annotated[TripAccess, Depends(require_trip_role("viewer"))]
Weather = Annotated[WeatherSource, Depends(get_weather_source)]


@router.get("/feasibility")
async def feasibility(
    trip_id: uuid.UUID, access: AnyMember, db: Db, weather: Weather
) -> list[IssueOut]:
    await service.fill_unchecked_zones(access.trip)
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


async def _draft_job(
    db: AsyncSession,
    access: TripAccess,
    ai: AiAccess,
    prompt: str,
    *,
    user: User,
    settings: Settings,
    geocoder: Geocoder,
    routing: Router,
    lodging_search: LodgingSearch,
) -> DraftJob:
    trip = access.trip
    return DraftJob(
        run_id=uuid.uuid4(),  # replaced by the stored run's id
        access=ai,
        trip=await trip_snapshot(db, trip),
        prompt=prompt,
        settings=settings,
        geocoder=geocoder,
        router=routing,
        lodging_search=lodging_search,
        locale=user.locale,
        day_position=await service.live_day_count(db, trip),
    )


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
            job = await _draft_job(
                db,
                access,
                ai,
                body.prompt,
                user=user,
                settings=settings,
                geocoder=geocoder,
                routing=routing,
                lodging_search=_lodging_search(request, geocoder, overpass, photon),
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


_JSON_BODY_MAX = 256 * 1024


def _coded(code: str, message: str, status_code: int = 422) -> CodedHTTPException:
    return CodedHTTPException(status_code, code, message)


async def _import_text(request: Request, max_file_bytes: int) -> tuple[str, str]:
    """The text to import and a label (file name or ''): pasted JSON `{"text": ...}` or one
    multipart `file` (.txt, .md, PDF). Raises coded 4xx errors; nothing is reserved yet."""
    content_type = request.headers.get("content-type", "").lower()
    try:
        if content_type.startswith("multipart/form-data"):
            data, file_name, _ = await read_form_file(request, max_file_bytes)
            return await file_text.file_to_text(file_name, data), file_text.clean_label(file_name)
        declared = declared_length(request)
        if declared is not None and declared > _JSON_BODY_MAX:
            raise HTTPException(413, "Body too large")
        raw = b""
        async for chunk in request.stream():
            raw += chunk
            if len(raw) > _JSON_BODY_MAX:
                raise HTTPException(413, "Body too large")
        try:
            body = ImportTextRequest.model_validate_json(raw)
        except ValueError:
            raise HTTPException(422, "Expected JSON {text}") from None
        return body.text, ""
    except file_text.FileTextError as exc:
        raise _coded(exc.code, str(exc), exc.status) from None


@router.post(
    "/planner-runs/import",
    status_code=201,
    openapi_extra={
        "requestBody": {
            "required": True,
            "content": {
                "application/json": ImportTextRequest.model_json_schema(),
                **FILE_BODY["requestBody"]["content"],  # type: ignore[index]
            },
        }
    },
)
async def import_plan(
    trip_id: uuid.UUID,
    request: Request,
    access: Editor,
    db: Db,
    ai: Annotated[AiAccess, Depends(fix_ai)],
    background: BackgroundTasks,
    user: Annotated[User, Depends(current_user)],
    settings: Annotated[Settings, Depends(get_settings)],
    geocoder: Annotated[Geocoder, Depends(get_geocoder)],
    routing: Annotated[Router, Depends(get_router)],
    overpass: Annotated[OverpassClient, Depends(get_poi_source)],
    photon: Annotated[PhotonAccommodationSearch | None, Depends(get_accommodation_search)],
    runner: Annotated[DraftRunner, Depends(get_draft_runner)],
) -> PlannerRunOut:
    """Starts an import run from pasted text (JSON `{text}`) or one uploaded file (multipart
    `file`: .txt, .md or a text PDF). Editor plus the caller's own key. The text is validated
    first (coded 413/415/422 errors, no usage reserved, no LLM call); then the daily
    `import` limit is reserved (429) and the draft pipeline runs after the response. The
    result is a proposed run reviewed and applied like a draft (days are appended)."""
    enforce_upload_rate(request, user.id, "planner_import_limiter", settings.upload_rate_limit)
    # Release the pooled connection: the body may take a while to arrive from a slow client.
    await db.commit()
    text, label = await _import_text(request, file_text.MAX_FILE_BYTES)
    try:
        text = importer.check_import_text(text)
    except importer.ImportTextError as exc:
        status_code = 413 if isinstance(exc, importer.ImportTextTooLong) else 422
        raise _coded(exc.code, str(exc), status_code) from None
    reservation = await ai_service.reserve_usage(
        db, ai.user_id, "import", ai.provider, ai.model, settings
    )
    try:
        run = await runs.create_limited_import_run(db, access, label)
        base = await _draft_job(
            db,
            access,
            ai,
            "",
            user=user,
            settings=settings,
            geocoder=geocoder,
            routing=routing,
            lodging_search=_lodging_search(request, geocoder, overpass, photon),
        )
        run_id = run.id
        out = PlannerRunOut.model_validate(run)
    except BaseException:
        await db.rollback()
        try:
            await ai_service.release_usage(db, reservation)
        except Exception:
            logger.exception("import run reservation could not be released")
        raise
    job = await importer.start_import(
        db, dataclasses.replace(base, run_id=run_id, reservation=reservation), text
    )
    if job is not None:
        background.add_task(runner, job)
        return out
    # the run failed before any LLM call (reservation released): answer with its failed state
    run = await runs.get_run(db, access.trip.id, run_id)
    return PlannerRunOut.model_validate(run)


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


@router.patch("/planner-runs/{run_id}/pick-place")
async def pick_place(
    trip_id: uuid.UUID, run_id: uuid.UUID, body: PickPlaceRequest, access: Editor, db: Db
) -> PlannerRunOut:
    """Re-picks a flagged place of a proposed run from its stored alternatives. Changes only
    the proposal. 409 unless the run is `proposed`, 422 for a place that is not an alternative."""
    return PlannerRunOut.model_validate(await runs.pick_place(db, access, run_id, body))


def _poi_cache(request: Request) -> PoiCache:
    """The POI cache shared with the places routes (same app state entry)."""
    state = request.app.state
    if not hasattr(state, "poi_cache"):
        state.poi_cache = new_poi_cache()
    cache: PoiCache = state.poi_cache
    return cache


@router.post("/days/{day_id}/overnight-suggestions")
async def overnight_suggestions(
    trip_id: uuid.UUID,
    day_id: uuid.UUID,
    request: Request,
    access: Annotated[TripAccess, Depends(require_trip_role("editor"))],
    db: Db,
    source: Annotated[PoiSource, Depends(get_poi_source)],
    cache: Annotated[PoiCache, Depends(_poi_cache)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> OvernightSuggestionsOut:
    """Where to cut a too-long drive day and places to sleep there (editor or higher). Reads the
    day's stored legs; writes nothing but the shared place cache."""
    day = await db.scalar(
        select(Day).where(Day.id == day_id, Day.trip_id == access.trip.id, Day.deleted_at.is_(None))
    )
    if day is None:
        raise HTTPException(404, "Day not found")
    return await overnight_service.overnight_suggestions(
        db, access, source, cache, request, settings, day
    )
