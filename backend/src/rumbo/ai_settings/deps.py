import uuid
from dataclasses import dataclass
from typing import Annotated

from fastapi import Depends
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings import service
from rumbo.ai_settings.errors import AiKeyRequired
from rumbo.ai_settings.models import UserAiProviderConfig
from rumbo.auth.models import User
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.integrations.llm.base import LlmClient

__all__ = ["AiAccess", "AiKeyRequired", "optional_ai", "require_ai"]


@dataclass(frozen=True)
class AiAccess:
    """The calling user's active, valid AI config. The key stays encrypted until ``client()``."""

    user_id: uuid.UUID
    provider: str
    model: str
    config: UserAiProviderConfig

    def client(self) -> LlmClient:
        """A new client on the user's key; the caller closes it (``async with``)."""
        return service.build_client_for(self.config)


async def require_ai(
    user: Annotated[User, Depends(current_user)],
    db: Annotated[AsyncSession, Depends(get_session)],
) -> AiAccess:
    """403 AI_KEY_REQUIRED unless the user has an active provider whose key is valid."""
    config = await service.get_active_config(db, user.id)
    if config is None or config.status != "valid":
        raise AiKeyRequired
    return AiAccess(user_id=user.id, provider=config.provider, model=config.model, config=config)


async def optional_ai(
    user: Annotated[User, Depends(current_user)],
    db: Annotated[AsyncSession, Depends(get_session)],
) -> AiAccess | None:
    """The caller's own valid AI access, or None (AI problems never fail the request)."""
    try:
        return await require_ai(user, db)
    except AiKeyRequired:
        return None
