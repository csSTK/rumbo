"""AI packing suggestions (rumbo-a2y.4). Nothing is saved: the caller reviews the result.

Trip data and existing titles reach the model as untrusted text. The output is validated against
a schema (one invalid item makes the whole output invalid, there is no partial result), titles the
list already has are dropped and at most 30 items are returned. `SuggestionItem` is the shared
item shape (the chat assistant reuses it)."""

import logging
import unicodedata
import uuid
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Any, Literal

from fastapi import HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator
from sqlalchemy import ColumnElement, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import service as ai_service
from rumbo.ai_settings.deps import AiAccess
from rumbo.ai_settings.metered import metered_client
from rumbo.checklist.categories import PRESET_CATEGORIES, normalize_category
from rumbo.checklist.models import ChecklistItem
from rumbo.checklist.prompts import MAX_SUGGESTIONS, SYSTEM_PROMPT, user_turn
from rumbo.checklist.schemas import Category, Quantity, Title
from rumbo.config import Settings
from rumbo.holidays.service import prompt_holidays
from rumbo.integrations.llm.types import LlmError, LlmOutputError, LlmRequest, Message
from rumbo.integrations.weather import DailyForecast, WeatherSource
from rumbo.planner.prompts import with_language
from rumbo.planner.wording import ask
from rumbo.pois.place_names import place_name
from rumbo.trips.models import Day, Place, Stay, Stop, Trip, TripMember

logger = logging.getLogger(__name__)

MAX_TOKENS = 2_500
MAX_EXISTING = 300  # titles sent to the model
FORECAST_DAYS_AHEAD = 15  # Open-Meteo window: today .. today + 14
FEATURE = "packing"  # own usage key and RUMBO_AI_LIMIT_PACKING


class SuggestionItem(BaseModel):
    """One suggested packing item (same limits as a checklist item)."""

    model_config = ConfigDict(extra="ignore")

    title: Title
    category: Category | None = None
    quantity: Quantity | None = None


class LlmItem(BaseModel):
    """An item as the model returns it. A category outside the presets is dropped (null), never a
    reason to reject the answer."""

    model_config = ConfigDict(extra="ignore")

    title: Title
    category: str | None = None
    quantity: Quantity | None = None

    @field_validator("category", mode="before")
    @classmethod
    def _preset_or_none(cls, value: object) -> str | None:
        if not isinstance(value, str):
            return None
        key = normalize_category(value[:200])
        return key if key in PRESET_CATEGORIES else None


class LlmSuggestions(BaseModel):
    model_config = ConfigDict(extra="ignore")

    items: Annotated[list[LlmItem], Field(max_length=200)]


Party = Literal["solo", "couple", "friends", "family"]


class SuggestionsIn(BaseModel):
    """What the caller adds to the automatic trip context. The occasion is untrusted text."""

    model_config = ConfigDict(extra="ignore")

    party: Party | None = None
    occasion: Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)] | None = None
    for_me: bool = False


class SuggestionsOut(BaseModel):
    items: list[SuggestionItem]


def normalize(title: str) -> str:
    return " ".join(unicodedata.normalize("NFKC", title).casefold().split())


def clean(parsed: LlmSuggestions, existing: list[str]) -> list[SuggestionItem]:
    """Drops titles already on the list (or repeated in the answer), keeps at most 30."""
    seen = {normalize(t) for t in existing}
    out: list[SuggestionItem] = []
    for item in parsed.items:
        key = normalize(item.title)
        if key in seen:
            continue
        seen.add(key)
        out.append(SuggestionItem(title=item.title, category=item.category, quantity=item.quantity))
        if len(out) == MAX_SUGGESTIONS:
            break
    return out


def _bad_gateway() -> HTTPException:
    return HTTPException(status.HTTP_502_BAD_GATEWAY, "The AI could not suggest items. Try again.")


async def _existing_titles(
    db: AsyncSession, trip_id: uuid.UUID, user_id: uuid.UUID | None
) -> list[str]:
    """Shared titles plus the caller's own private ones; other members' private items never
    reach the model."""
    visible: ColumnElement[bool] = ChecklistItem.private_user_id.is_(None)
    if user_id is not None:
        visible = or_(visible, ChecklistItem.private_user_id == user_id)
    rows = await db.scalars(
        select(ChecklistItem.title).where(
            ChecklistItem.trip_id == trip_id, ChecklistItem.deleted_at.is_(None), visible
        )
    )
    return list(rows)


async def _places(
    db: AsyncSession, trip: Trip, lang: str | None = None
) -> tuple[list[Place], list[tuple[str, int]]]:
    """Places of the trip in priority order (destination, stays, stops) and the stays' nights."""
    ids: list[uuid.UUID] = [trip.destination_place_id] if trip.destination_place_id else []
    stays = (
        await db.execute(
            select(Stay.place_id, Stay.nights)
            .where(Stay.trip_id == trip.id, Stay.deleted_at.is_(None))
            .order_by(Stay.position)
        )
    ).all()
    ids += [p for p, _ in stays]
    ids += list(
        await db.scalars(
            select(Stop.place_id)
            .join(Day, Day.id == Stop.day_id)
            .where(
                Day.trip_id == trip.id,
                Day.deleted_at.is_(None),
                Stop.deleted_at.is_(None),
                Stop.place_id.is_not(None),
            )
            .order_by(Day.position, Stop.position)
            .limit(50)
        )
    )
    found = {p.id: p for p in await db.scalars(select(Place).where(Place.id.in_(set(ids))))}
    ordered: list[Place] = []
    for pid in ids:
        if pid in found and found[pid] not in ordered:
            ordered.append(found[pid])
    names = {p.id: place_name(p, lang) for p in ordered}
    return ordered, [(names.get(pid, ""), n) for pid, n in stays]


async def main_place(db: AsyncSession, trip: Trip) -> Place | None:
    """The trip's main place: destination first, else the first stay, else the first stop."""
    places, _ = await _places(db, trip)
    return places[0] if places else None


async def _weather(
    trip: Trip,
    place: Place | None,
    source: WeatherSource | None,
    today: date | None = None,
    lang: str | None = None,
) -> dict[str, Any] | None:
    """A short summary for the trip dates inside the forecast window; None on any problem."""
    if source is None or place is None or trip.start_date is None:
        return None
    first = today or datetime.now(UTC).date()
    last = first + timedelta(days=FORECAST_DAYS_AHEAD - 1)
    start = max(trip.start_date, first)
    end = min(trip.end_date or trip.start_date + timedelta(days=13), last)
    if start > end:
        return None
    lon, lat = place.location
    try:
        days: list[DailyForecast] = await source.forecast(
            (round(lon, 2), round(lat, 2)), start, end
        )
    except Exception as exc:  # WeatherError or anything else: the summary is optional
        logger.warning("Weather lookup failed: %s", type(exc).__name__)
        return None
    temps_max = [d.temp_max for d in days if d.temp_max is not None]
    temps_min = [d.temp_min for d in days if d.temp_min is not None]
    rain = [d.precipitation_probability for d in days if d.precipitation_probability is not None]
    if not (temps_max or temps_min or rain):
        return None
    out: dict[str, Any] = {
        "place": place_name(place, lang),
        "from": start.isoformat(),
        "to": end.isoformat(),
    }
    if temps_min:
        out["lowest_temp_c"] = round(min(temps_min))
    if temps_max:
        out["highest_temp_c"] = round(max(temps_max))
    if rain:
        out["max_rain_probability_percent"] = max(rain)
    return out


def _season(month: int, latitude: float) -> str:
    names = ("winter", "spring", "summer", "autumn")
    index = (month % 12) // 3  # Dec-Feb 0, Mar-May 1, Jun-Aug 2, Sep-Nov 3
    return names[(index + (2 if latitude < 0 else 0)) % 4]


async def automatic_context(
    db: AsyncSession, trip: Trip, place: Place | None = None
) -> dict[str, Any]:
    """Trusted facts derived from the trip: month names of its dates, the season(s) by the
    hemisphere of the main place (not for the tropics), trip length and number of travellers.
    Shared by the suggestions endpoint and the chat assistant."""
    out: dict[str, Any] = {}
    if trip.start_date:
        end = max(trip.end_date or trip.start_date, trip.start_date)
        days = min((end - trip.start_date).days + 1, 366)
        months: list[date] = []  # first day seen of each distinct (year, month)
        for k in range(days):
            d = trip.start_date + timedelta(days=k)
            if not months or (months[-1].year, months[-1].month) != (d.year, d.month):
                months.append(d)
        out["months"] = [d.strftime("%B") for d in months]
        out["trip_days"] = days
        if place is not None and abs(place.location[1]) >= 15:
            seasons: list[str] = []
            for d in months:
                name = _season(d.month, place.location[1])
                if name not in seasons:
                    seasons.append(name)
            out["seasons"] = seasons
    count = await db.scalar(
        select(func.count()).select_from(TripMember).where(TripMember.trip_id == trip.id)
    )
    if count:
        out["travellers"] = count
    return out


async def suggest(
    db: AsyncSession,
    trip: Trip,
    access: AiAccess,
    settings: Settings,
    weather: WeatherSource | None = None,
    locale: str = "en",
    user_id: uuid.UUID | None = None,
    options: SuggestionsIn | None = None,
) -> list[SuggestionItem]:
    """Suggestions for the trip's packing list, without the titles it already has. The daily
    limit raises 429 before any call; AI or output problems are a 502 (nothing partial)."""
    # Check the limit and reserve the call first: over the limit nothing external (weather) runs.
    reservation = await ai_service.reserve_usage(
        db, access.user_id, FEATURE, access.provider, access.model, settings
    )
    try:
        existing, request = await _build_request(db, trip, weather, locale, user_id, options)
    except BaseException:
        await ai_service.release_usage(db, reservation)
        raise
    try:
        async with metered_client(
            db, access, FEATURE, settings, check_limit=False, reservation=reservation
        ) as client:
            try:
                parsed = await ask(client, request, LlmSuggestions)
            except LlmOutputError:
                parsed = await ask(client, request, LlmSuggestions)  # retried once
    except HTTPException:
        raise
    except LlmError:
        raise _bad_gateway() from None
    except Exception as exc:
        logger.error("packing suggestions failed: %s", type(exc).__name__)
        raise _bad_gateway() from None
    return clean(parsed, existing)


async def _build_request(
    db: AsyncSession,
    trip: Trip,
    weather: WeatherSource | None,
    locale: str,
    user_id: uuid.UUID | None,
    options: SuggestionsIn | None,
) -> tuple[list[str], LlmRequest]:
    """The existing titles and the model request (trip context, weather, holidays)."""
    existing = await _existing_titles(db, trip.id, user_id)
    places, stays = await _places(db, trip, locale)
    options = options or SuggestionsIn()
    context: dict[str, Any] = {"travel_style": trip.travel_style}
    context.update(await automatic_context(db, trip, places[0] if places else None))
    if options.party:
        context["party"] = options.party
    if options.for_me:
        context["for_me"] = True
    if trip.start_date:
        context["start_date"] = trip.start_date.isoformat()
    if trip.end_date:
        context["end_date"] = trip.end_date.isoformat()
    if stays:
        context["stays"] = [{"name": n, "nights": k} for n, k in stays]
    countries = sorted({p.country_code for p in places})
    if countries:
        context["countries"] = countries
    if found := await prompt_holidays(db, trip):
        context["holidays"] = found
    if forecast := await _weather(trip, places[0] if places else None, weather, lang=locale):
        context["weather"] = forecast
    request = LlmRequest(
        system=with_language(SYSTEM_PROMPT, locale),
        messages=[
            Message(
                role="user", content=user_turn(context, existing[:MAX_EXISTING], options.occasion)
            )
        ],
        response_schema=LlmSuggestions,
        max_tokens=MAX_TOKENS,
        effort="low",
    )
    return existing, request
