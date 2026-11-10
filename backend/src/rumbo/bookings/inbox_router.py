from typing import Annotated

from fastapi import APIRouter, Depends

from rumbo.ai_settings.deps import AiAccess, require_ai
from rumbo.auth.models import User
from rumbo.bookings.inbox import forwarding_address
from rumbo.bookings.schemas import InboxAddressOut
from rumbo.common.auth import current_user
from rumbo.config import Settings, get_settings

router = APIRouter(prefix="/inbox", tags=["bookings"])


@router.get("/address")
async def get_forwarding_address(
    _ai: Annotated[AiAccess, Depends(require_ai)],  # 403 AI_KEY_REQUIRED without a valid key
    user: Annotated[User, Depends(current_user)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> InboxAddressOut:
    return InboxAddressOut(
        address=forwarding_address(user.inbox_token, settings.imap_address),
    )
