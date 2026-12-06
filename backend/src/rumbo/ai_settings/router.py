from typing import Annotated

from fastapi import APIRouter, Depends, Response, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import service
from rumbo.ai_settings.schemas import (
    ActiveProviderIn,
    AiSettingsOut,
    Provider,
    ProviderConfigIn,
    ProviderOut,
    UsageSummary,
    WebSearchIn,
)
from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session

router = APIRouter(prefix="/ai-settings", tags=["ai-settings"])

Db = Annotated[AsyncSession, Depends(get_session)]
CurrentUser = Annotated[User, Depends(current_user)]


@router.get("")
async def get_ai_settings(user: CurrentUser, db: Db) -> AiSettingsOut:
    return await service.get_settings_view(db, user.id)


@router.put("/providers/{provider}")
async def save_provider(
    provider: Provider, body: ProviderConfigIn, user: CurrentUser, db: Db
) -> ProviderOut:
    return await service.save_config(db, user.id, provider, body)


@router.delete("/providers/{provider}", status_code=status.HTTP_204_NO_CONTENT)
async def delete_provider(provider: Provider, user: CurrentUser, db: Db) -> Response:
    await service.delete_config(db, user.id, provider)
    return Response(status_code=status.HTTP_204_NO_CONTENT)


@router.put("/active")
async def set_active(body: ActiveProviderIn, user: CurrentUser, db: Db) -> AiSettingsOut:
    await service.set_active_provider(db, user.id, body.provider)
    return await service.get_settings_view(db, user.id)


@router.put("/web-search")
async def set_web_search(body: WebSearchIn, user: CurrentUser, db: Db) -> AiSettingsOut:
    await service.set_web_search_enabled(db, user.id, body.enabled)
    return await service.get_settings_view(db, user.id)


@router.get("/usage")
async def get_usage(user: CurrentUser, db: Db) -> UsageSummary:
    return await service.usage_summary(db, user.id)
