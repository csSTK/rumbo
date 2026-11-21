from typing import Annotated, get_args

from fastapi import APIRouter, Depends
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings.deps import AiAccess, require_ai
from rumbo.auth.models import User
from rumbo.checklist import suggestions
from rumbo.checklist.categories import PresetCategory
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings
from rumbo.integrations.weather import WeatherSource, get_weather_source
from rumbo.trips.access import TripAccess, require_trip_role

router = APIRouter(prefix="/trips/{trip_id}/checklist", tags=["checklist"])

Editor = Annotated[TripAccess, Depends(require_trip_role("editor"))]

Viewer = Annotated[TripAccess, Depends(require_trip_role("viewer"))]


class CategoriesOut(BaseModel):
    keys: list[PresetCategory]


@router.get("/categories")
async def preset_categories(access: Viewer) -> CategoriesOut:
    """The preset category keys in display order (the UI translates them)."""
    return CategoriesOut(keys=list(get_args(PresetCategory)))


@router.post("/suggestions")
async def suggest_items(
    access: Editor,
    db: Annotated[AsyncSession, Depends(get_session)],
    ai: Annotated[AiAccess, Depends(require_ai)],
    settings: Annotated[Settings, Depends(get_settings)],
    weather: Annotated[WeatherSource, Depends(get_weather_source)],
    user: Annotated[User, Depends(current_user)],
    body: suggestions.SuggestionsIn | None = None,
) -> suggestions.SuggestionsOut:
    """Packing items the AI proposes for this trip, minus the titles already on the list.
    Optional body: party, occasion (untrusted, 300 chars), for_me.
    Nothing is saved. Editor or owner plus the caller's own key (403 AI_KEY_REQUIRED); 429 at
    the daily limit, 502 when the AI gave nothing valid."""
    items = await suggestions.suggest(
        db, access.trip, ai, settings, weather, user.locale, user.id, body
    )
    return suggestions.SuggestionsOut(items=items)
