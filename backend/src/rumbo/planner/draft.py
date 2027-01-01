"""The itinerary draft pipeline (docs/AI_FLOW.md section 1), a fixed workflow, not an agent:

1. [LLM] draft  -> `LlmDraft` (structured output, streamed; invalid output is retried once)
2. [code] resolve places: geocode every `location_hint`; no match = flagged `unresolved`, never
   guessed. `place_id` comes from here only, never from the model.
3. [code] legs between consecutive resolved stops with the trip's vehicle profile (in memory,
   no RouteLeg rows are written), toll countries
4. [code] feasibility checks on the in-memory draft
5. blocking issues (severity `error`) -> ONE repair round in the same conversation, then 2-4
   again; the result is proposed with the issues that remain.

Everything the model returns is untrusted: it is validated and turned into a `DraftProposal`
that the user applies later. Geocoding and routing calls are capped per draft.
"""

import asyncio
import logging
import uuid
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from typing import Any, Protocol

from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings.deps import AiAccess
from rumbo.ai_settings.metered import MeteredClient, metered_client
from rumbo.ai_settings.models import UserAiProviderConfig, UserAiSettings
from rumbo.common.db import get_sessionmaker
from rumbo.config import Settings
from rumbo.holidays.service import prompt_holidays, stored_holidays
from rumbo.integrations.country import known_country as resolve_country
from rumbo.integrations.geocoding import Geocoder, GeocodingError
from rumbo.integrations.geocoding.base import GeocodedPlace
from rumbo.integrations.llm.types import (
    Completed,
    LlmAuthError,
    LlmError,
    LlmOutputError,
    LlmQuotaError,
    LlmRateLimitError,
    LlmRefusalError,
    LlmRequest,
    LlmTruncatedError,
    Message,
    TextPart,
)
from rumbo.integrations.routing import Router, RoutingError, Unroutable, VehicleDimensions
from rumbo.planner import feasibility as f
from rumbo.planner import runs
from rumbo.planner import service as planner_service
from rumbo.planner import transport as tr
from rumbo.planner.draft_schemas import LlmDraft, LlmStayDraft
from rumbo.planner.plausibility import Destination, check_place
from rumbo.planner.price_level import price_tier
from rumbo.planner.prompts import (
    OPENING_HOURS_CODES,
    SYSTEM_PROMPT,
    repair_turn,
    user_turn,
    with_language,
)
from rumbo.planner.schemas import (
    DraftDay,
    DraftIssue,
    DraftLodging,
    DraftProposal,
    DraftStay,
    DraftStop,
    PlaceAlternative,
    PlaceCheckReason,
)
from rumbo.pois.accommodation import AccommodationUnavailableError
from rumbo.pois.place_names import place_name
from rumbo.pois.schemas import AccommodationOut
from rumbo.pois.service import upsert_places
from rumbo.pois.tolls import countries_needing_tolls
from rumbo.trips.legs import routing_profile, vehicle_dimensions
from rumbo.trips.models import Place, Stay, Trip

logger = logging.getLogger(__name__)

MAX_TOKENS = 32_000
MAX_GEOCODE_CALLS = 80
MAX_ROUTE_CALLS = 120
MAX_ROUTE_FAILURES = 3  # consecutive routing errors before no more pairs are tried
MAX_LODGING_SEARCHES = 20  # lodging name searches per draft (the repair round shares them)
MAX_REPAIR_ROUNDS = 1
REPAIR_CODES = frozenset({"stop_outside_presence"}) | OPENING_HOURS_CODES  # trigger the repair
MAX_ISSUES = 200  # DraftProposal.issues limit
MAX_ASSUMPTIONS = 50  # DraftProposal.assumptions limit
MAX_RUNNING_DRAFTS = 2  # per user and trip

LonLat = tuple[float, float]
BBox = tuple[float, float, float, float]


class LodgingSearch(Protocol):
    """Lodging search by name near a stay (production: `pois.accommodation.search_accommodation`
    with the app's providers and cache, built by the router). Raises
    `AccommodationUnavailableError` when every source failed."""

    async def __call__(
        self, db: AsyncSession, *, query: str, near: LonLat, bbox: BBox | None, lang: str
    ) -> list[AccommodationOut]: ...


@dataclass(frozen=True)
class TripSnapshot:
    """The trip fields the draft needs, copied at request time (the request session is gone
    when the pipeline runs)."""

    title: str
    travel_style: str
    start_date: date | None
    end_date: date | None
    vehicle_profile: str | None
    max_drive_minutes_per_day: int | None
    ev_range_km: int | None
    daily_budget_minor: int | None
    daily_budget_currency: str | None
    # {name, country_code (omitted when unknown), longitude, latitude} of the trip's destination
    # place (see `load_destination`); the name is provider data, so it only travels inside
    # <untrusted>.
    destination: dict[str, Any] | None = None
    # [{name, nights, price_tier (omitted when unknown)}] of the trip's live stays in order (see
    # `load_stays`); same provider-data caveat as the destination.
    stays: list[dict[str, Any]] | None = None
    # {name, country_code (omitted when unknown), longitude, latitude} of the trip origin (home)
    # place; same caveat
    origin: dict[str, Any] | None = None
    # Fixed transport bookings as prompt data (see `transport_prompt`): no codes, prices, notes
    transport: list[dict[str, Any]] | None = None
    # The windows themselves by day position, for the feasibility checks (not sent to the model)
    windows: Mapping[int, tuple[tr.DayTransport, ...]] | None = None
    # Camper size for routing the draft's legs (not sent to the model)
    dimensions: VehicleDimensions | None = None
    # Stored public holidays inside the trip dates (see `holidays.service.prompt_holidays`):
    # date, country, local_name, name. Third-party text, so it only travels inside <untrusted>.
    holidays: list[dict[str, str]] | None = None

    def for_prompt(self) -> dict[str, Any]:
        # The daily budget is per person (trips.daily_budget_minor); the key says so to the model.
        names = {
            "daily_budget_minor": "daily_budget_per_person_minor",
            "daily_budget_currency": "daily_budget_per_person_currency",
        }
        return {
            names.get(k, k): v
            for k, v in vars(self).items()
            if v is not None and k not in ("windows", "dimensions")
        }


async def load_origin(
    db: AsyncSession, trip: Trip, lang: str | None = None
) -> dict[str, Any] | None:
    """The trip's origin place as prompt data, or None when none is set."""
    if trip.origin_place_id is None:
        return None
    place = await db.get(Place, trip.origin_place_id)
    if place is None:
        return None
    lon, lat = place.location
    out: dict[str, Any] = {"name": place_name(place, lang), "longitude": lon, "latitude": lat}
    country = known_country(place)
    if country is not None:  # no 'ZZ' or empty code reaches the model
        out["country_code"] = country
    return out


def _local(moment: Any) -> str:
    return f"{moment:%Y-%m-%dT%H:%M}"


def _hhmm(minutes: int) -> str:
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def transport_prompt(
    windows: Mapping[int, Any], start_date: date | None
) -> list[dict[str, Any]] | None:
    """Each transport booking once, with local departure/arrival and 1-based trip day numbers.
    Only kind, number, place names and times: never confirmation codes, prices, notes or files."""
    seen: dict[str, tr.DayTransport] = {}
    for pos in sorted(windows):
        for w in windows[pos]:
            seen.setdefault(w.booking_id, w)
    out = []
    for w in sorted(seen.values(), key=lambda w: w.departure):
        item: dict[str, Any] = {
            "kind": w.kind,
            "number": w.number,
            "from": w.from_name,
            "to": w.to_name,
            "departs_local": _local(w.departure),
            "arrives_local": _local(w.arrival),
        }
        if start_date is not None:
            item["departure_day"] = (w.departure.date() - start_date).days + 1
            item["arrival_day"] = (w.arrival.date() - start_date).days + 1
        out.append({k: v for k, v in item.items() if v is not None})
    return out or None


def day_transport_prompt(windows: Any) -> list[dict[str, Any]]:
    """One day's transport as prompt data: the busy local time ranges next to the booking."""
    return [
        {
            "kind": w.kind,
            "number": w.number,
            "from": w.from_name,
            "to": w.to_name,
            "departs_local": _local(w.departure),
            "arrives_local": _local(w.arrival),
            "travelling_today": [f"{_hhmm(a)}-{_hhmm(b)}" for a, b in w.busy],
        }
        for w in windows
    ]


async def trip_snapshot(db: AsyncSession, trip: Trip, lang: str | None = None) -> TripSnapshot:
    """The request-time snapshot of the trip for a draft or reflow job."""
    windows = await planner_service.day_transport(db, trip)
    return TripSnapshot(
        title=trip.title,
        travel_style=trip.travel_style,
        start_date=trip.start_date,
        end_date=trip.end_date,
        vehicle_profile=trip.vehicle_profile,
        max_drive_minutes_per_day=trip.max_drive_minutes_per_day,
        ev_range_km=trip.ev_range_km,
        daily_budget_minor=trip.daily_budget_minor,
        daily_budget_currency=trip.daily_budget_currency,
        destination=await load_destination(db, trip, lang),
        stays=await load_stays(db, trip, lang),
        origin=await load_origin(db, trip, lang),
        transport=transport_prompt(windows, trip.start_date),
        windows={pos: tuple(ws) for pos, ws in windows.items()} or None,
        dimensions=vehicle_dimensions(trip.travel_style, trip.vehicle_profile, trip),
        holidays=await prompt_holidays(db, trip) or None,
    )


async def load_destination(
    db: AsyncSession, trip: Trip, lang: str | None = None
) -> dict[str, Any] | None:
    """The trip's destination place as prompt data, or None when none is set. country_code is
    left out when the country is unknown (no 'ZZ' or empty code reaches the model)."""
    if trip.destination_place_id is None:
        return None
    place = await db.get(Place, trip.destination_place_id)
    if place is None:
        return None
    lon, lat = place.location
    out: dict[str, Any] = {"name": place_name(place, lang), "longitude": lon, "latitude": lat}
    country = known_country(place)
    if country is not None:
        out["country_code"] = country
    return out


def known_country(place: Place) -> str | None:
    """The stored ISO alpha-2 country when valid, else the country of the place's point; None
    when neither resolves (placeholder 'ZZ', empty or malformed code, open sea)."""
    lon, lat = place.location
    return resolve_country(place.country_code, (lon, lat))


async def load_stays(
    db: AsyncSession, trip: Trip, lang: str | None = None
) -> list[dict[str, Any]] | None:
    """The trip's live stays as prompt data (name of the place, nights), or None when none."""
    rows = (
        await db.execute(
            select(Place, Stay.nights)
            .join(Place, Place.id == Stay.place_id)
            .where(Stay.trip_id == trip.id, Stay.deleted_at.is_(None))
            .order_by(Stay.position)
        )
    ).all()
    out: list[dict[str, Any]] = []
    for place, nights in rows:
        stay: dict[str, Any] = {"name": place_name(place, lang), "nights": nights}
        tier = price_tier(known_country(place))
        if tier is not None:  # closed int 1..4; omitted when the country has no data
            stay["price_tier"] = tier
        out.append(stay)
    return out or None


@dataclass(frozen=True)
class DraftJob:
    run_id: uuid.UUID
    access: AiAccess
    trip: TripSnapshot
    prompt: str
    settings: Settings
    geocoder: Geocoder
    router: Router
    # Resolves a stay's lodging hints; None = lodgings are dropped (never invented)
    lodging_search: LodgingSearch | None = None
    # AiUsage row reserved by the request handler (``service.reserve_usage``); settled by run_draft
    reservation: uuid.UUID | None = None
    # Variants of the same pipeline (reflow of one day sets these):
    feature: str = "draft"  # AiUsage feature and daily limit
    system: str = SYSTEM_PROMPT
    schema: type[LlmDraft] = LlmStayDraft
    first_turn: str | None = None  # replaces the draft user turn
    locale: str = "en"  # the requesting user's language for the model's replies
    # stop index of the current day -> its existing place (a stop's `keep` in the model output)
    pinned: Mapping[int, Resolved] = field(default_factory=dict)
    # fields merged into the stored proposal (reflow: day id and versions)
    proposal_extra: Mapping[str, Any] = field(default_factory=dict)
    # Version (`verified_at`, set on every save) of the key config at request time, copied
    # once: the config object may be expired or detached by the time the background run starts.
    key_version: datetime | None = None

    def __post_init__(self) -> None:
        if self.key_version is None and self.access.config is not None:
            object.__setattr__(self, "key_version", self.access.config.verified_at)

    # Repair rounds after the first answer (an import has none: it states what the text says)
    repair_rounds: int = MAX_REPAIR_ROUNDS
    # trip position of the first draft day (reflow: the real day's position, for date checks)
    day_position: int = 0


DraftRunner = Callable[[DraftJob], Awaitable[None]]


async def run_in_own_session(job: DraftJob) -> None:
    """Production runner (FastAPI background task): its own DB session."""
    try:
        async with get_sessionmaker()() as db:
            await run_draft(db, job)
    except Exception as exc:
        logger.error("draft run %s could not start: %s", job.run_id, type(exc).__name__)


def get_draft_runner() -> DraftRunner:
    """Dependency, so tests inject a runner they can await."""
    return run_in_own_session


# --- failure messages (safe to show; never contain prompts, keys or provider text) ----------


class DraftFailed(Exception):
    """The run cannot produce a proposal; the message is shown to the user and `code` is stored
    on the run so the UI can react."""

    code = "draft_failed"


AI_KEY_REMOVED = "ai_key_removed"


class AiKeyChanged(DraftFailed):
    """The user's key was removed, replaced, switched or marked invalid while the run was going."""

    code = AI_KEY_REMOVED

    def __init__(self) -> None:
        super().__init__(
            "Your AI key was removed or changed while this ran, so the run was stopped. "
            "Start it again with your current key."
        )


async def _ensure_key_unchanged(db: AsyncSession, job: DraftJob) -> None:
    """Fails the run unless the user's active provider config is still the one it started with:
    same provider, same row version (`verified_at`, so a replaced key or model counts) and still
    valid. Reads plain columns so a stale session cache can't hide a change."""
    active = (
        await db.execute(
            select(UserAiSettings.active_provider).where(
                UserAiSettings.user_id == job.access.user_id
            )
        )
    ).scalar_one_or_none()
    row = None
    if active == job.access.provider:
        row = (
            await db.execute(
                select(UserAiProviderConfig.status, UserAiProviderConfig.verified_at).where(
                    UserAiProviderConfig.user_id == job.access.user_id,
                    UserAiProviderConfig.provider == active,
                )
            )
        ).one_or_none()
    if row is None or row.status != "valid" or row.verified_at != job.key_version:
        raise AiKeyChanged


# Kind-specific failure wording, keyed by `DraftJob.feature`.
_FAILURE_TEXT: dict[str, dict[str, str]] = {
    "draft": {
        "refusal": "The model declined to draft this trip. Try rephrasing your request.",
        "truncated": "The draft was too long for the model to finish. Try fewer days.",
        "invalid": "The model did not return a valid draft. Try again.",
        "unexpected": "The draft failed unexpectedly. Try again.",
        "failed": "The draft failed.",
        "timeout": "The draft took too long. Try again.",
    },
    "reflow": {
        "refusal": "The model declined to plan this day. Try rephrasing your request.",
        "truncated": "The day plan was too long for the model to finish. Try fewer stops.",
        "invalid": "The model did not return a valid day plan. Try again.",
        "unexpected": "The day plan failed unexpectedly. Try again.",
        "failed": "The day plan failed.",
        "timeout": "The day plan took too long. Try again.",
    },
    "import": {
        "refusal": "The model declined to read this text. Check the text and try again.",
        "truncated": "The text produced a plan too long for the model to finish. Try less text.",
        "invalid": "The model did not return a valid plan from this text. Try again.",
        "unexpected": "The import failed unexpectedly. Try again.",
        "failed": "The import failed.",
        "timeout": "The import took too long. Try again.",
    },
}


def _failure_texts(feature: str) -> dict[str, str]:
    return _FAILURE_TEXT.get(feature, _FAILURE_TEXT["draft"])


def _failure_code(exc: LlmError) -> str:
    if isinstance(exc, LlmAuthError):
        return "ai_key_rejected"
    if isinstance(exc, LlmQuotaError):
        return "ai_quota"
    if isinstance(exc, LlmRateLimitError):
        return "ai_rate_limited"
    if isinstance(exc, LlmRefusalError):
        return "ai_refusal"
    if isinstance(exc, LlmTruncatedError):
        return "ai_truncated"
    if isinstance(exc, LlmOutputError):
        return "ai_invalid_output"
    return "ai_unavailable"


def _failure_message(exc: LlmError, feature: str = "draft") -> str:
    texts = _failure_texts(feature)
    if isinstance(exc, LlmAuthError):
        return "Your AI provider rejected the API key. Update it in the AI settings."
    if isinstance(exc, LlmQuotaError):
        return "Your AI provider reports no credit or quota left."
    if isinstance(exc, LlmRateLimitError):
        return "Your AI provider is rate limiting requests. Try again in a few minutes."
    if isinstance(exc, LlmRefusalError):
        return texts["refusal"]
    if isinstance(exc, LlmTruncatedError):
        return texts["truncated"]
    if isinstance(exc, LlmOutputError):
        return texts["invalid"]
    return "The AI provider could not be reached or failed. Try again later."


# --- LLM -------------------------------------------------------------------------------------


def _request(job: DraftJob, messages: list[Message]) -> LlmRequest:
    return LlmRequest(
        system=with_language(job.system, job.locale),
        messages=messages,
        response_schema=job.schema,
        max_tokens=MAX_TOKENS,
        effort="medium",
    )


async def _stream_once(
    client: MeteredClient, request: LlmRequest, schema: type[LlmDraft]
) -> tuple[LlmDraft, str]:
    response = None
    async for event in client.stream(request):
        if isinstance(event, Completed):
            response = event.response
    if response is None:
        raise LlmOutputError("The stream ended without a response.")
    if response.stop_reason == "refusal":
        raise LlmRefusalError("The model refused the request.")
    if response.stop_reason == "max_tokens":
        raise LlmTruncatedError("The output hit max_tokens before it was complete.")
    if isinstance(response.parsed, schema):
        return response.parsed, response.model
    try:
        return schema.model_validate_json(response.text), response.model
    except ValidationError:
        raise LlmOutputError("The model output did not match the expected schema.") from None


async def _ask(
    db: AsyncSession, client: MeteredClient, job: DraftJob, messages: list[Message]
) -> tuple[LlmDraft, str]:
    """One draft call; invalid output is retried once."""
    await _ensure_key_unchanged(db, job)
    request = _request(job, messages)
    try:
        return await _stream_once(client, request, job.schema)
    except LlmOutputError:
        await _ensure_key_unchanged(db, job)
        return await _stream_once(client, request, job.schema)


# --- resolve, legs, feasibility ---------------------------------------------------------------


@dataclass(frozen=True)
class Resolved:
    place_id: uuid.UUID
    location: LonLat
    country_code: str
    opening_hours: str | None
    price_hint_minor: int | None
    price_hint_currency: str | None
    planned_arrival: time | None = None  # kept stops of a reflow only
    bbox: BBox | None = None  # area places (a stay's city): the lodging search is limited to it
    stop_id: uuid.UUID | None = None  # kept stops of a reflow only: the live stop
    timezone: str | None = None  # IANA zone of the place (sunset check)
    hours_confirmed_for: date | None = None  # kept stops of a reflow only
    # Plausibility check (see `_geocode`): why the pick looks wrong and the other results of the
    # same geocoder answer, stored as places so each can be re-picked.
    check_place: PlaceCheckReason | None = None
    alternatives: tuple[PlaceAlternative, ...] = ()


class Budget:
    """Per-draft caps on external calls, shared by the draft and the repair round, plus caches
    so a hint or a stop pair seen twice costs nothing."""

    def __init__(self) -> None:
        self.geocode_calls = 0
        self.route_calls = 0
        self.places: dict[str, Resolved | None] = {}
        self.legs: dict[
            tuple[LonLat, LonLat], tuple[int, int, tuple[str, ...], int | None, bool | None] | None
        ] = {}
        self.routing_down = False
        self.route_failures = 0  # consecutive provider errors; any answer resets it
        self.failed_pairs: set[tuple[LonLat, LonLat]] = set()  # provider error, not "no road"
        self.lodging_calls = 0
        self.lodging_down = False
        self.lodgings: dict[tuple[str, LonLat], LodgingFound | None] = {}


@dataclass(frozen=True)
class LodgingFound:
    hit: AccommodationOut
    check_place: PlaceCheckReason | None = None
    alternatives: tuple[PlaceAlternative, ...] = ()


def _destination(job: DraftJob) -> Destination | None:
    dest = job.trip.destination
    if dest is None:
        return None
    return Destination(longitude=dest["longitude"], latitude=dest["latitude"])


def _alternative(place: Place) -> PlaceAlternative:
    lon, lat = place.location
    return PlaceAlternative(
        place_id=place.id,
        name=place.name[:200],
        longitude=lon,
        latitude=lat,
        country=place.country_code[:10],
    )


def _query(hint: str, region: str) -> str:
    if region and region.lower() not in hint.lower():
        return f"{hint}, {region}"
    return hint


async def _resolve(
    db: AsyncSession,
    job: DraftJob,
    budget: Budget,
    draft: LlmDraft,
) -> list[list[Resolved | None]]:
    near: LonLat | None = None
    dest = job.trip.destination
    if dest is not None:  # bias the first search to the destination until a stop is known
        near = (dest["longitude"], dest["latitude"])
    previous: LonLat | None = None  # last accepted place: the plausibility check measures from it
    out: list[list[Resolved | None]] = []
    for day in draft.days:
        row: list[Resolved | None] = []
        used: set[int] = set()
        for stop in day.stops:
            keep = getattr(stop, "keep", None)
            if isinstance(keep, int) and keep in job.pinned and keep not in used:
                used.add(keep)  # an existing stop of the day: no geocoding, each kept once
                kept = job.pinned[keep]
                near = previous = kept.location
                row.append(kept)
                continue
            query = _query(stop.location_hint, draft.region)
            if query in budget.places:
                found = budget.places[query]
            elif budget.geocode_calls >= MAX_GEOCODE_CALLS:
                found = None
            else:
                budget.geocode_calls += 1
                found = await _geocode(db, job, query, near, stop.location_hint, previous)
                budget.places[query] = found
            if found is not None:
                near = previous = found.location
            row.append(found)
        out.append(row)
    return out


async def _resolve_stays(
    db: AsyncSession, job: DraftJob, budget: Budget, draft: LlmDraft
) -> list[Resolved | None]:
    """Geocode each stay's location_hint (same caps and cache as the stops). Biased to the
    trip destination for the first stay, then to the previous stay."""
    stays = getattr(draft, "stays", [])
    near: LonLat | None = None
    if job.trip.destination is not None:
        near = (job.trip.destination["longitude"], job.trip.destination["latitude"])
    previous: LonLat | None = None
    out: list[Resolved | None] = []
    for stay in stays:
        query = _query(stay.location_hint, draft.region)
        if query in budget.places:
            found = budget.places[query]
        elif budget.geocode_calls >= MAX_GEOCODE_CALLS:
            found = None
        else:
            budget.geocode_calls += 1
            found = await _geocode(db, job, query, near, stay.location_hint, previous)
            budget.places[query] = found
        if found is not None:
            near = previous = found.location
        out.append(found)
    return out


async def _geocode(
    db: AsyncSession,
    job: DraftJob,
    query: str,
    near: LonLat | None,
    hint: str,
    previous: LonLat | None = None,
) -> Resolved | None:
    """The top geocoder result as a place. When the plausibility check flags it (far from the
    destination or the previous accepted place, or its name shares no word with the hint), up to
    5 other results of the same answer are stored as places too, so the user can re-pick one."""
    try:
        results = await job.geocoder.search(query, near, lang=job.locale[:2])
    except GeocodingError:
        return None
    if not results:
        return None
    (place,) = await upsert_places(db, results[:1], job.locale)
    check = check_place(
        hint,
        results[0],
        results[1:],
        travel_style=job.trip.travel_style,
        destination=_destination(job),
        previous=previous,
    )
    alternatives: tuple[PlaceAlternative, ...] = ()
    if check.needs_check and check.alternatives:
        rows = await upsert_places(db, check.alternatives, job.locale)
        alternatives = tuple(_alternative(r) for r in rows)
    lon, lat = place.location
    return Resolved(
        place_id=place.id,
        location=(lon, lat),
        country_code=place.country_code,
        opening_hours=place.opening_hours,
        price_hint_minor=place.price_hint_minor,
        price_hint_currency=place.price_hint_currency,
        bbox=place.bbox,
        timezone=place.timezone,
        check_place=check.reason if check.needs_check else None,
        alternatives=alternatives,
    )


async def _find_lodging(
    db: AsyncSession, job: DraftJob, budget: Budget, hint: str, stay: Resolved
) -> LodgingFound | None:
    """The first real lodging hit (never a plain address) for a hint near the stay's place, or
    None (nothing found, cap reached, provider busy or down). A provider failure stops further
    searches."""
    key = (hint.casefold(), stay.location)
    if key in budget.lodgings:
        return budget.lodgings[key]
    if job.lodging_search is None or budget.lodging_down:
        return None
    if budget.lodging_calls >= MAX_LODGING_SEARCHES:
        return None
    budget.lodging_calls += 1
    try:
        hits = await job.lodging_search(
            db, query=hint, near=stay.location, bbox=stay.bbox, lang=job.locale[:2]
        )
    except AccommodationUnavailableError:  # includes a provider rate limit
        budget.lodging_down = True
        return None
    real = [h for h in hits if h.kind != "address"]
    found = _check_lodging(hint, real, stay) if real else None
    budget.lodgings[key] = found
    return found


def _lodging_candidate(hit: AccommodationOut) -> GeocodedPlace:
    return GeocodedPlace(
        name=hit.name,
        longitude=hit.longitude,
        latitude=hit.latitude,
        address=hit.address,
        country_code=hit.country_code,
        timezone=hit.timezone,
        category=hit.category,
        external_ref=str(hit.id),
    )


def _check_lodging(hint: str, hits: list[AccommodationOut], stay: Resolved) -> LodgingFound:
    """The first hit plus its plausibility check: a lodging should lie in (or within 30 km of)
    the stay's area, and its name should share a word with the hint. The other hits of the same
    search are the alternatives (they are already stored places)."""
    first = hits[0]
    check = check_place(
        hint,
        _lodging_candidate(first),
        [_lodging_candidate(h) for h in hits[1:]],
        travel_style="city_trip",
        destination=Destination(stay.location[0], stay.location[1], stay.bbox),
    )
    if not check.needs_check:
        return LodgingFound(first)
    by_id = {str(h.id): h for h in hits}
    alternatives = tuple(
        PlaceAlternative(
            place_id=by_id[a.external_ref].id,
            name=a.name[:200],
            longitude=a.longitude,
            latitude=a.latitude,
            country=a.country_code[:10],
        )
        for a in check.alternatives
    )
    return LodgingFound(first, check.reason, alternatives)


async def _resolve_lodgings(
    db: AsyncSession,
    job: DraftJob,
    budget: Budget,
    draft: LlmDraft,
    stay_places: list[Resolved | None],
) -> tuple[list[list[DraftLodging]], list[str]]:
    """Per stay the lodgings whose hint the search resolved (a place only from the search), and
    an assumption note for every one that was dropped."""
    out: list[list[DraftLodging]] = []
    notes: list[str] = []
    for stay, place in zip(getattr(draft, "stays", []), stay_places, strict=False):
        kept: list[DraftLodging] = []
        for lodging in stay.lodgings:
            found = (
                await _find_lodging(db, job, budget, lodging.location_hint, place)
                if place is not None
                else None
            )
            if found is None:
                notes.append(
                    f"Lodging '{lodging.name}' in {stay.name} could not be found, "
                    "so it is not part of the plan."
                )
                continue
            hit = found.hit
            kept.append(
                DraftLodging(
                    name=hit.name,  # what apply saves, not the model's hint name
                    place_id=hit.id,
                    longitude=hit.longitude,
                    latitude=hit.latitude,
                    first_night=lodging.first_night,
                    last_night=lodging.last_night,
                    check_place=found.check_place,
                    alternatives=list(found.alternatives),
                )
            )
        out.append(kept)
    return out, notes


def _arrival(stop: Any, resolved: Resolved | None) -> time | None:
    """A kept stop's planned time wins; else the model's optional local arrival time."""
    if resolved is not None and resolved.planned_arrival is not None:
        return resolved.planned_arrival
    return getattr(stop, "arrival_time", None)


@dataclass(frozen=True)
class _Pos:
    day: int
    stop: int


# (from, to, metres, seconds, unpaved metres, ferry) of one in-memory draft leg.
_DraftLeg = tuple[_Pos, _Pos, int, int, int | None, bool | None]


def _lodged_days(draft: LlmDraft, stay_lodgings: list[list[DraftLodging]] | None) -> set[int]:
    """Draft day indexes whose night is covered by a proposed lodging of their stay (night n of
    a stay = the stay's n-th day)."""
    lodged: set[int] = set()
    first_day = 0
    for stay, lodgings in zip(getattr(draft, "stays", []), stay_lodgings or [], strict=False):
        for lodging in lodgings:
            last = min(lodging.last_night, stay.nights - 1)
            lodged.update(first_day + n for n in range(lodging.first_night, last + 1))
        first_day += stay.nights
    return lodged


def _assess(
    job: DraftJob,
    draft: LlmDraft,
    resolved: list[list[Resolved | None]],
    legs: list[_DraftLeg],
    extra_issues: list[DraftIssue],
    stay_places: list[Resolved | None] | None = None,
    stay_lodgings: list[list[DraftLodging]] | None = None,
    lodging_notes: list[str] | None = None,
    holidays: dict[int, bool | str] | None = None,
) -> tuple[DraftProposal, bool]:
    """Feasibility on the in-memory draft. Returns the proposal and whether it has blocking
    issues."""
    trip = job.trip
    day_ids = [uuid.uuid4() for _ in draft.days]
    stop_ids = [[uuid.uuid4() for _ in d.stops] for d in draft.days]
    windows = {pos: list(ws) for pos, ws in (trip.windows or {}).items()}
    overnight = tr.overnight_positions(windows)
    lodged = _lodged_days(draft, stay_lodgings)
    days = [
        f.DayData(
            id=day_ids[i],
            position=job.day_position + i,
            has_lodging=i in lodged,
            has_overnight_transport=(job.day_position + i) in overnight,
            transport=tuple(windows.get(job.day_position + i, ())),
        )
        for i in range(len(draft.days))
    ]
    stops = [
        f.StopData(
            id=stop_ids[i][j],
            day_id=day_ids[i],
            position=j,
            kind=s.kind,
            name=s.name,
            place_resolved=resolved[i][j] is not None,
            opening_hours=r.opening_hours if (r := resolved[i][j]) else None,
            planned_arrival=_arrival(s, r),
            duration_minutes=s.duration_minutes,
            price_hint_minor=r.price_hint_minor if r else None,
            price_hint_currency=r.price_hint_currency if r else None,
            lon=r.location[0] if r else None,
            lat=r.location[1] if r else None,
            timezone=r.timezone if r else None,
            hours_confirmed_for=r.hours_confirmed_for if r else None,
        )
        for i, d in enumerate(draft.days)
        for j, s in enumerate(d.stops)
    ]
    leg_data = [
        f.LegData(
            stop_ids[a.day][a.stop],
            stop_ids[b.day][b.stop],
            "drive",
            dist,
            dur,
            unpaved_m=unpaved,
            has_ferry=ferry,
        )
        for a, b, dist, dur, unpaved, ferry in legs
    ]
    found = f.run_checks(
        f.TripData(
            travel_style=trip.travel_style,
            start_date=trip.start_date,
            vehicle_profile=trip.vehicle_profile,
            max_drive_minutes_per_day=trip.max_drive_minutes_per_day,
            ev_range_km=trip.ev_range_km,
            daily_budget_minor=trip.daily_budget_minor,
            daily_budget_currency=trip.daily_budget_currency,
        ),
        days,
        stops,
        leg_data,
        holidays={day_ids[i]: hit for i, hit in (holidays or {}).items() if hit},
    )
    day_index = {d: i for i, d in enumerate(day_ids)}
    stop_index = {s: j for row in stop_ids for j, s in enumerate(row)}
    issues = [
        DraftIssue(
            severity=i.severity,
            day_index=day_index.get(i.day_id) if i.day_id else None,
            stop_index=stop_index.get(i.stop_id) if i.stop_id else None,
            code=i.code,
            message=i.message[:2_000],
            params=i.params,
        )
        for i in found
    ] + extra_issues
    stays = list(getattr(draft, "stays", []))
    first_day = 0
    for stay, place in zip(stays, stay_places or [], strict=False):
        if place is None:  # blocks apply like an unresolved stop, so it triggers the repair round
            issues.append(
                DraftIssue(
                    severity="error",
                    day_index=first_day,
                    code="unresolved_place",
                    message=f"The stay place '{stay.name}' could not be found on the map.",
                    params={"name": stay.name, "stay": 1},
                )
            )
        first_day += stay.nights
    # DraftProposal holds at most MAX_ISSUES; keep the blocking ones (stable sort, errors first).
    issues.sort(key=lambda i: i.severity != "error")
    issues = issues[:MAX_ISSUES]
    proposal = DraftProposal(
        days=[
            DraftDay(
                title=d.title,
                stops=[
                    DraftStop(
                        name=s.name,
                        place_id=(r.place_id if (r := resolved[i][j]) else None),
                        unresolved=resolved[i][j] is None,
                        longitude=(r.location[0] if (r := resolved[i][j]) else None),
                        latitude=(r.location[1] if (r := resolved[i][j]) else None),
                        kind=s.kind,
                        duration_minutes=s.duration_minutes,
                        reason=s.reason,
                        kept_stop_id=(r.stop_id if (r := resolved[i][j]) else None),
                        check_place=(r.check_place if r else None),
                        alternatives=list(r.alternatives) if r else [],
                    )
                    for j, s in enumerate(d.stops)
                ],
            )
            for i, d in enumerate(draft.days)
        ],
        stays=[
            DraftStay(
                name=stay.name,
                place_id=(r.place_id if r else None),
                unresolved=r is None,
                longitude=(r.location[0] if r else None),
                latitude=(r.location[1] if r else None),
                nights=stay.nights,
                lodgings=(stay_lodgings[k] if stay_lodgings else []),
                check_place=(r.check_place if r else None),
                alternatives=list(r.alternatives) if r else [],
            )
            for k, (stay, r) in enumerate(zip(stays, stay_places or [], strict=True))
        ],
        assumptions=[*draft.assumptions, *(lodging_notes or [])][:MAX_ASSUMPTIONS],
        issues=issues,
    )
    # A stop while travelling is only a warning for the user, but the model must fix it.
    return proposal, any(i.severity == "error" or i.code in REPAIR_CODES for i in issues)


async def _legs(
    job: DraftJob,
    budget: Budget,
    draft: LlmDraft,
    resolved: list[list[Resolved | None]],
) -> tuple[list[_DraftLeg], list[DraftIssue]]:
    """Legs between stops that are neighbours in the draft and both resolved, with the same
    profile as saved legs (city trips on foot). Other trips without a vehicle profile get none."""
    profile = routing_profile(job.trip.travel_style, job.trip.vehicle_profile)
    if profile is None:
        return [], []
    order = [(_Pos(i, j), r) for i, row in enumerate(resolved) for j, r in enumerate(row)]
    legs: list[_DraftLeg] = []
    issues: list[DraftIssue] = []
    unavailable = False
    for (pa, ra), (pb, rb) in zip(order, order[1:], strict=False):
        if ra is None or rb is None:
            continue
        key = (ra.location, rb.location)
        if key not in budget.legs:
            if budget.routing_down or budget.route_calls >= MAX_ROUTE_CALLS:
                unavailable = True
                continue
            budget.route_calls += 1
            budget.legs[key] = await _route(job, budget, ra.location, rb.location, profile)
        leg = budget.legs[key]
        if leg is None:
            unavailable = unavailable or budget.routing_down or key in budget.failed_pairs
            continue
        distance_m, duration_s, countries, unpaved_m, has_ferry = leg
        # Walking legs never carry road hazards.
        walking = profile == "foot"
        legs.append(
            (
                pa,
                pb,
                distance_m,
                duration_s,
                None if walking else unpaved_m,
                None if walking else has_ferry,
            )
        )
        tolls = [] if job.trip.travel_style == "city_trip" else countries_needing_tolls(countries)
        if tolls:
            issues.append(
                DraftIssue(
                    severity="warning",
                    day_index=pb.day,
                    stop_index=pb.stop,
                    code="toll",
                    message=f"The drive to this stop needs a toll or vignette in {', '.join(tolls)}.",  # noqa: E501
                    params={"countries": ",".join(tolls)},
                )
            )
    if unavailable:
        issues.append(
            DraftIssue(
                severity="warning",
                code="routing_unavailable",
                message="Some drive times could not be computed, so the checks may miss problems.",
            )
        )
    return legs, issues


async def _route(
    job: DraftJob, budget: Budget, origin: LonLat, destination: LonLat, profile: str
) -> Any:
    try:
        result = await job.router.route(
            origin,
            destination,
            profile,  # type: ignore[arg-type]
            dimensions=job.trip.dimensions,
        )
    except RoutingError as exc:
        # Quota and missing key apply to every later call too; other errors may be one pair, but
        # a few in a row mean the provider is down: stop trying (each hang costs the timeout).
        budget.failed_pairs.add((origin, destination))
        budget.route_failures += 1
        if exc.http_status in (429, 503) or budget.route_failures >= MAX_ROUTE_FAILURES:
            budget.routing_down = True
        return None
    budget.route_failures = 0
    if isinstance(result, Unroutable):  # a result, not an error: no drive time
        return None
    return (
        result.distance_m,
        result.duration_s,
        result.countries,
        result.unpaved_m,
        result.has_ferry,
    )


async def _draft_holiday_flags(
    db: AsyncSession,
    job: DraftJob,
    draft: LlmDraft,
    resolved: list[list[Resolved | None]],
    stay_places: list[Resolved | None],
) -> dict[int, bool | str]:
    """Draft day index -> the holiday's local name (True when it has none) when a stored public
    holiday (DB only, never fetched) falls on that day's date in its country: the stay's place,
    else the last resolved stop, else the trip destination. Empty for an undated trip."""
    start = job.trip.start_date
    if start is None:
        return {}
    stay_of_day: list[Resolved | None] = []
    for stay, place in zip(getattr(draft, "stays", []), stay_places, strict=False):
        stay_of_day.extend([place] * stay.nights)
    dest = job.trip.destination
    dest_country = (dest or {}).get("country_code")
    dated: dict[int, tuple[date, str]] = {}
    for i in range(len(draft.days)):
        stay = stay_of_day[i] if i < len(stay_of_day) else None
        last = next((r for r in reversed(resolved[i]) if r is not None), None)
        country = (
            (resolve_country(stay.country_code, stay.location) if stay else None)
            or (resolve_country(last.country_code, last.location) if last else None)
            or resolve_country(dest_country)
        )
        if country is not None:
            dated[i] = (start + timedelta(days=job.day_position + i), country)
    if not dated:
        return {}
    stored = await stored_holidays(
        db,
        {c for _, c in dated.values()},
        min(d for d, _ in dated.values()),
        max(d for d, _ in dated.values()),
    )
    return {
        i: stored[(country, when)][0].local_name or True
        for i, (when, country) in dated.items()
        if (country, when) in stored
    }


async def _assess_draft(
    db: AsyncSession, job: DraftJob, budget: Budget, draft: LlmDraft
) -> tuple[DraftProposal, bool]:
    stay_places = await _resolve_stays(db, job, budget, draft)
    stay_lodgings, lodging_notes = await _resolve_lodgings(db, job, budget, draft, stay_places)
    resolved = await _resolve(db, job, budget, draft)
    legs, extra = await _legs(job, budget, draft, resolved)
    holidays = await _draft_holiday_flags(db, job, draft, resolved, stay_places)
    return _assess(
        job, draft, resolved, legs, extra, stay_places, stay_lodgings, lodging_notes, holidays
    )


# --- pipeline --------------------------------------------------------------------------------


def _issues_for_model(proposal: DraftProposal, draft: LlmDraft) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    for i in proposal.issues:
        item: dict[str, Any] = {
            "severity": i.severity,
            "code": i.code,
            "day_index": i.day_index,
            "stop_index": i.stop_index,
            "message": i.message,
        }
        if i.day_index is not None and i.stop_index is not None:
            item["location_hint"] = draft.days[i.day_index].stops[i.stop_index].location_hint
        out.append(item)
    return out


async def _pipeline(
    db: AsyncSession, job: DraftJob, client: MeteredClient
) -> tuple[DraftProposal, str | None]:
    budget = Budget()
    first = job.first_turn or user_turn(job.trip.for_prompt(), job.prompt)
    messages = [Message(role="user", content=first)]
    draft, model = await _ask(db, client, job, messages)
    proposal, blocking = await _assess_draft(db, job, budget, draft)
    for _ in range(job.repair_rounds if blocking else 0):
        messages = [
            *messages,
            Message(role="assistant", content=[TextPart(text=draft.model_dump_json())]),
            Message(role="user", content=repair_turn(_issues_for_model(proposal, draft))),
        ]
        try:
            fixed, fixed_model = await _ask(db, client, job, messages)
        except LlmAuthError, DraftFailed:
            raise
        except LlmError:
            break  # keep the first draft with its issues
        try:
            fixed_proposal, _ = await _assess_draft(db, job, budget, fixed)
        except Exception as exc:
            logger.error("draft repair assessment failed: %s", type(exc).__name__)
            break  # keep the first draft with its issues
        draft, model, proposal = fixed, fixed_model, fixed_proposal
    return proposal, model


async def run_draft(db: AsyncSession, job: DraftJob) -> None:
    """Runs the pipeline for a `running` planner run and finishes it: `proposed`, or `failed`
    with a safe message. Never raises."""
    proposal: DraftProposal | None = None
    model: str | None = None
    error: str | None = None
    error_code: str | None = None
    try:
        async with metered_client(
            db,
            job.access,
            job.feature,
            job.settings,
            check_limit=False,
            reservation=job.reservation,
        ) as client:
            async with asyncio.timeout(job.settings.draft_timeout):
                proposal, model = await _pipeline(db, job, client)
        await _ensure_key_unchanged(db, job)  # before the result is saved
    except DraftFailed as exc:
        proposal = None
        error = str(exc)
        error_code = exc.code
    except TimeoutError:
        logger.error("draft pipeline timed out run=%s", job.run_id)
        error = _failure_texts(job.feature)["timeout"]
        error_code = "timeout"
    except LlmError as exc:
        error = _failure_message(exc, job.feature)
        error_code = _failure_code(exc)
    except Exception as exc:
        logger.error("draft pipeline failed run=%s error=%s", job.run_id, type(exc).__name__)
        error = _failure_texts(job.feature)["unexpected"]
        error_code = "unexpected"
    try:
        if proposal is not None:
            stored = {**proposal.model_dump(mode="json"), **job.proposal_extra}
            await runs.set_proposed(db, job.run_id, stored, model)
        else:
            await db.rollback()
            await runs.set_failed(
                db, job.run_id, error or _failure_texts(job.feature)["failed"], error_code
            )
    except Exception as exc:
        logger.error("draft run %s could not be finished: %s", job.run_id, type(exc).__name__)
        try:
            await db.rollback()
            await runs.set_failed(
                db, job.run_id, _failure_texts(job.feature)["unexpected"], "unexpected"
            )
        except Exception as exc2:
            logger.error("draft run %s left running: %s", job.run_id, type(exc2).__name__)


__all__ = ["DraftJob", "DraftRunner", "TripSnapshot", "get_draft_runner", "run_draft"]
