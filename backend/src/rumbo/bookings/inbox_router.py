import uuid
from typing import Annotated

from fastapi import APIRouter, Depends, Query, status
from sqlalchemy.ext.asyncio import AsyncSession

from rumbo.ai_settings.deps import AiAccess, require_ai
from rumbo.auth.models import User
from rumbo.bookings import inbox_service
from rumbo.bookings.inbox import forwarding_address
from rumbo.bookings.inbox_schemas import ConfirmDraftIn, InboundEmailOut, InboxStatus
from rumbo.bookings.schemas import BookingOut, InboxAddressOut
from rumbo.common.auth import current_user
from rumbo.common.db import get_session
from rumbo.config import Settings, get_settings

router = APIRouter(prefix="/inbox", tags=["bookings"])

Db = Annotated[AsyncSession, Depends(get_session)]
CurrentUser = Annotated[User, Depends(current_user)]


@router.get("/address")
async def get_forwarding_address(
    _ai: Annotated[AiAccess, Depends(require_ai)],  # 403 AI_KEY_REQUIRED without a valid key
    user: Annotated[User, Depends(current_user)],
    settings: Annotated[Settings, Depends(get_settings)],
) -> InboxAddressOut:
    return InboxAddressOut(
        address=forwarding_address(user.inbox_token, settings.imap_address),
    )


@router.get("/emails")
async def list_emails(
    user: CurrentUser,
    db: Db,
    status: Annotated[list[InboxStatus] | None, Query()] = None,
) -> list[InboundEmailOut]:
    """Open items by default (pending, needs_review, failed); `?status=` (repeatable) overrides."""
    return await inbox_service.list_emails(db, user, tuple(status) if status else None)


@router.get("/emails/{email_id}")
async def get_email(email_id: uuid.UUID, user: CurrentUser, db: Db) -> InboundEmailOut:
    return await inbox_service.get_email(db, user, email_id)


@router.post("/emails/{email_id}/drafts/{index}/confirm", status_code=status.HTTP_201_CREATED)
async def confirm_draft(
    email_id: uuid.UUID, index: int, body: ConfirmDraftIn, user: CurrentUser, db: Db
) -> BookingOut:
    return await inbox_service.confirm_draft(db, user, email_id, index, body)


@router.post("/emails/{email_id}/drafts/{index}/dismiss")
async def dismiss_draft(
    email_id: uuid.UUID, index: int, user: CurrentUser, db: Db
) -> InboundEmailOut:
    return await inbox_service.dismiss_draft(db, user, email_id, index)


@router.post("/emails/{email_id}/ignore")
async def ignore_email(email_id: uuid.UUID, user: CurrentUser, db: Db) -> InboundEmailOut:
    return await inbox_service.ignore_email(db, user, email_id)


@router.post("/emails/{email_id}/retry")
async def retry_email(email_id: uuid.UUID, user: CurrentUser, db: Db) -> InboundEmailOut:
    return await inbox_service.retry_email(db, user, email_id)
